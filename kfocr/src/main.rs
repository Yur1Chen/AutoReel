//! 用 tack-ocr 识别一张或多张图片，打印每行文本 + 框坐标。
//!
//! 用法：
//!   kfocr <图片> [<图片2> ...]     单张或少量图片
//!   kfocr --list <文件>             每行一个图片路径，模型只加载一次
//!   kfocr --marker <比例> --list <文件>
//!                                   只采样「行首淡黄像素占比」，不做 OCR（供引擎判本机 ID）
//!
//! 选项：
//!   --models <目录>                 模型目录（也读环境变量 TACK_OCR_MODELS；两者都没有就报错退出）
//!   --no-prefilter                  关掉前置空槽/底色过滤（A/B 用）
//!   --no-dedup                      关掉帧间去重（A/B 用）
//!   --no-crop                       关掉击杀横幅「先切后识」预处理（A/B 用）
//!   --debug-crop <目录>             把切出来的 killer/victim 子图落盘到指定目录，方便肉眼核对
//!   --prefilter-min <比例>          前置过滤的「击杀条像素占比」阈值，默认 0.06
//!   --dedup-max <比例>              判定两帧相同的平均绝对差上限（0-1），默认 0.012
//!
//! 批量模式（图片数 > 1）下，每张图之前先输出一行 `F<TAB><路径>` 作为分组标记，
//! 其后是该图的识别结果：
//!   i \t y0 \t y1 \t x0 \t x1 \t score \t text
//!
//! 性能（docs/BENCHMARKS.md）：
//! 1. 前置过滤：killings 条只在屏幕上有击杀时才存在。一帧截图里若几乎没有击杀条
//!    的底色/文字/图标像素，就直接跳过推理——空槽占绝大多数帧（实测 720 帧里 499 帧
//!    没有任何文本），这一步砍掉的是纯浪费。
//! 2. 帧间去重：击杀条一行停留 4-5s，2fps 下连续 6-10 帧内容几乎不变。把上一帧采样
//!    成 32×8 灰度块算平均绝对差（MAD），够像就直接复用上一帧的识别结果，不再推理。
//!    去重只在同一槽位（同一父目录）内做，槽位切换时自然不成立。
//! 3. 先切后识：Valorant 击杀条右对齐，且枪械图标始终位于「阵营色斜切分界线 x_split」
//!    左侧。通过独立宽松色带定位 x_split、右对齐固定比例去右头像、黄边/自适应峰值回扫 +
//!    只向左扩展的白字兜底链（中段列底色校验）+ 窄条件左头像边角修剪、纯白宽连通域剥离
//!    枪械图标，拆出干净的 killer_crop 与 victim_crop 分别送入 OCR，保持原 TSV 协议与
//!    --no-crop 逐字节兼容。

use std::collections::VecDeque;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Instant;

/// 特征采样的步长：760×50 的裁剪图按 2 采样只剩 ~9.5k 个点，微秒级。
const FEAT_STRIDE: u32 = 2;
/// 帧间去重的降采样尺寸（宽 × 高）。
const GRAY_W: usize = 32;
const GRAY_H: usize = 8;

/// 右侧英雄头像左边缘距离画面右边缘的固定比例（基于 1440p 实测：110px / 50px = 2.20）。
const RIGHT_AVATAR_OFFSET_RATIO: f64 = 2.20;
/// 阵营色斜切分界线右侧的安全留白比例（跳过斜切角，避开左半边底色）。
const CHEVRON_RIGHT_PAD_RATIO: f64 = 0.16;
/// 判定为枪械/武器图标的纯白连通域最小宽度比例（相对槽位高度 H）。
const GUN_MIN_WIDTH_RATIO: f64 = 0.65;

fn usage() {
    eprintln!("用法:");
    eprintln!("  kfocr <图片> [<图片2> ...]");
    eprintln!("  kfocr --list <文件>             # 每行一个图片路径");
    eprintln!("  kfocr --marker <比例> --list <文件>  # 只算行首黄框占比，输出 M<TAB>百分比<TAB>路径 (路径含 TAB 时只切前两段)");
    eprintln!("  kfocr --models <目录> ...       # 指定模型目录（也可用环境变量 TACK_OCR_MODELS）");
    eprintln!("  --no-prefilter / --no-dedup     # 关掉前置过滤 / 帧间去重 (A/B 用)");
    eprintln!("  --no-crop                       # 关掉击杀条先切后识预处理 (A/B 用)");
    eprintln!("  --structured                    # 先切后识命中时追加 S<TAB>team<TAB>yellow_border<TAB>killer<TAB>victim");
    eprintln!("  --upscale <0|2|3|4>             # 识别前上采样倍率（先切后识默认 2，--no-crop 默认按环境变量/3）");
    eprintln!("  --debug-crop <目录>             # 导出 killer/victim 裁剪图用于调试");
    eprintln!("  --prefilter-min <比例>          # 击杀条底色占比低于它就算空槽，默认 0.06");
    eprintln!("  --prefilter-yellow <比例>       # 行首金框兜底：有金框就不算空槽，默认 0.01");
    eprintln!("  --dedup-max <比例>              # 帧间 MAD 上限 (0,1)，默认 0.012；关去重用 --no-dedup");
    eprintln!("  --with-marker <比例>            # OCR 同趟顺手输出有文本帧的金框分值 M<TAB>百分比<TAB>路径");
}

// ---------- 前置过滤专用（保持 HEAD 严格语义，确保 --no-crop 逐字节一致） ----------

#[inline]
fn is_teal_strict(r: i32, g: i32, b: i32) -> bool {
    g >= 130 && b >= 120 && r <= 130 && (g - r) >= 35 && (b - r) >= 20
}

#[inline]
fn is_red_strict(r: i32, g: i32, b: i32) -> bool {
    r >= 140 && g <= 100 && b <= 100 && (r - g) >= 50
}

#[inline]
fn is_yellow(r: i32, g: i32, b: i32) -> bool {
    r >= 185 && g >= 185 && b <= 165 && (r - b) >= 55 && (g - b) >= 55 && (r - g).abs() <= 35
}

// ---------- 先切后识专用（允许浅色/暖色游戏背景把半透明底色冲淡） ----------

#[inline]
fn is_teal_band(r: i32, g: i32, b: i32) -> bool {
    // 暖亮背景下实测青绿底如 (143,160,136)、(136,152,121)：b-r 可略负(-15)，
    // 但 g 始终显著高于 r，且 r 不高于 b 超过 25（可稳定排除黄框与暖色墙面）。
    g >= 110 && b >= 95 && r <= 175 && (g - r) >= 12 && (r - b) <= 25
}

#[inline]
fn is_red_band(r: i32, g: i32, b: i32) -> bool {
    // 兼容原版深红与 Valorant 实测珊瑚红底色（如 [238, 103, 84]、[206, 100, 73]）
    r >= 120 && g <= 135 && b <= 130 && (r - g) >= 30 && (r - b) >= 35
}

#[inline]
fn is_bright_white(r: i32, g: i32, b: i32) -> bool {
    let min_c = r.min(g).min(b);
    let max_c = r.max(g).max(b);
    min_c >= 185 && (max_c - min_c) <= 45
}

// 一行击杀条裁剪图里「行首淡黄像素」的占比（%）。
//
// 游戏用淡黄色画本机玩家的头像框：R/G 高、B 低、R≈G。采样与阈值固定在
// 步长 3、xMax 取整这两条上（与历史成片一致），改它会让本机 ID 的判定跟着变。
fn marker_score(img: &image::RgbaImage, fraction: f64, stride: u32) -> f64 {
    let x_max = (img.width() as f64 * fraction) as u32;
    let mut hit: u64 = 0;
    let mut tot: u64 = 0;
    for px in (0..x_max).step_by(stride as usize) {
        for py in (0..img.height()).step_by(stride as usize) {
            let p = img.get_pixel(px, py);
            let (r, g, b) = (p[0] as i32, p[1] as i32, p[2] as i32);
            tot += 1;
            if is_yellow(r, g, b) {
                hit += 1;
            }
        }
    }
    if tot == 0 {
        return 0.0;
    }
    100.0 * hit as f64 / tot as f64
}

/// 一帧裁剪图的廉价像素特征（不做推理，纯扫描）。
///
/// 击杀条是「队伍色底 + 白字 + 深色描边」的实心面板：本机/队友侧是青绿，敌方侧是红，
/// 本机玩家那一行行首还有淡黄头像框。空白槽位露出的是游戏画面，蓝通道普遍偏低、
/// 也不会有大面积近白像素，因此这几个比例天然分开（阈值见 `Feat::is_empty`）。
#[derive(Default, Clone, Copy)]
struct Feat {
    n: u32,
    teal: u32,
    red: u32,
    yellow: u32,
}

impl Feat {
    fn frac(&self, v: u32) -> f64 {
        if self.n == 0 {
            0.0
        } else {
            v as f64 / self.n as f64
        }
    }
    /// 击杀条底色（青绿 + 红）占比：面板在不在屏幕上的主判据。
    fn color(&self) -> f64 {
        self.frac(self.teal + self.red)
    }
    /// 判空：击杀条根本没在屏幕上，直接跳过推理。
    ///
    /// 两个条件同时不成立才算空——底色没有、行首金框也没有。金框是「本机在杀手位」最强的信号
    /// （实测真击杀帧最低 0.0239），拿它做兜底，即使哪天击杀条底色判据失灵（换配色/滤镜），
    /// 也不会把真击杀帧当空槽丢掉。误判成「有内容」只是多跑一次推理，代价可接受；
    /// 反过来误判成空槽会直接丢击杀，所以这里宁松勿紧。
    fn is_empty(&self, min_color: f64, min_yellow: f64) -> bool {
        self.color() < min_color && self.frac(self.yellow) < min_yellow
    }
}

fn analyze(img: &image::RgbaImage) -> Feat {
    let mut f = Feat::default();
    for py in (0..img.height()).step_by(FEAT_STRIDE as usize) {
        for px in (0..img.width()).step_by(FEAT_STRIDE as usize) {
            let p = img.get_pixel(px, py);
            let (r, g, b) = (p[0] as i32, p[1] as i32, p[2] as i32);
            f.n += 1;
            if is_teal_strict(r, g, b) {
                f.teal += 1;
            }
            if is_red_strict(r, g, b) {
                f.red += 1;
            }
            if is_yellow(r, g, b) {
                f.yellow += 1;
            }
        }
    }
    f
}

/// 先切后识的水平切分结果（坐标均在原槽位图坐标系内）。
#[derive(Debug, Clone, Copy)]
struct KillfeedCrops {
    killer_x0: u32,
    killer_x1: u32,
    victim_x0: u32,
    victim_x1: u32,
    left_is_teal: bool,
    self_yellow_border: bool,
}

#[derive(Debug, Clone, Copy)]
enum CropFallback {
    NoSplit,
    NarrowWindow,
}

#[derive(Default)]
struct CropStats {
    hit: usize,
    fb_no_split: usize,
    fb_narrow: usize,
    fb_ocr_err: usize,
}

impl CropStats {
    fn fallback_total(&self) -> usize {
        self.fb_no_split + self.fb_narrow + self.fb_ocr_err
    }
}

/// 计算单列中段行（y0_cc..y1_cc，排除白字像素）的阵营底色占比。
fn col_mid_team_ratio(
    img: &image::RgbaImage,
    x: usize,
    y0_cc: usize,
    y1_cc: usize,
    left_is_teal: bool,
) -> f64 {
    let mut non_white = 0usize;
    let mut hit = 0usize;
    for y in y0_cc..y1_cc {
        let p = img.get_pixel(x as u32, y as u32);
        let (r, g, b) = (p[0] as i32, p[1] as i32, p[2] as i32);
        if is_bright_white(r, g, b) {
            continue;
        }
        non_white += 1;
        let ok = if left_is_teal {
            is_teal_band(r, g, b)
        } else {
            is_red_band(r, g, b)
        };
        if ok {
            hit += 1;
        }
    }
    if non_white == 0 {
        0.0
    } else {
        hit as f64 / non_white as f64
    }
}

/// 对单槽位击杀条进行水平切分，分离出纯净的 killer 与 victim 文本区间。
/// 若找不到明确的阵营色跳变点或切分窗口异常，返回 Err(CropFallback) 由上层回退整图识别。
fn segment_killfeed(img: &image::RgbaImage) -> Result<KillfeedCrops, CropFallback> {
    let (w, h) = (img.width() as usize, img.height() as usize);
    if w < 120 || h < 20 {
        return Err(CropFallback::NarrowWindow);
    }

    // 1. 仅采样上下背景带（避开中间白色文字与枪械），用宽松色带统计每列青绿与珊瑚红像素数
    let b_top0 = (h * 8 / 100).max(2);
    let b_top1 = (h * 28 / 100).max(b_top0 + 2);
    let b_bot0 = h.saturating_sub(h * 28 / 100);
    let b_bot1 = h.saturating_sub((h * 8 / 100).max(2));
    let band_h = (b_top1 - b_top0) + b_bot1.saturating_sub(b_bot0);
    if band_h == 0 {
        return Err(CropFallback::NarrowWindow);
    }

    let mut col_teal = vec![0usize; w];
    let mut col_red = vec![0usize; w];
    for x in 0..w {
        let mut t = 0usize;
        let mut r_cnt = 0usize;
        for y in (b_top0..b_top1).chain(b_bot0..b_bot1) {
            let p = img.get_pixel(x as u32, y as u32);
            let (r, g, b) = (p[0] as i32, p[1] as i32, p[2] as i32);
            if is_teal_band(r, g, b) {
                t += 1;
            }
            if is_red_band(r, g, b) {
                r_cnt += 1;
            }
        }
        col_teal[x] = t;
        col_red[x] = r_cnt;
    }

    // 2. 滑动窗口寻找青绿 ↔ 珊瑚红的锐利跳变点 x_split
    let s: Vec<f64> = (0..w)
        .map(|x| (col_red[x] as f64 - col_teal[x] as f64) / band_h as f64)
        .collect();

    let win = (h * 28 / 100).clamp(8, 20);
    let mut best_split: Option<usize> = None;
    let mut best_score = 0.0f64;

    if w > win * 2 {
        for x in win..(w - win) {
            let left_mean: f64 = s[(x - win)..x].iter().sum::<f64>() / win as f64;
            let right_mean: f64 = s[x..(x + win)].iter().sum::<f64>() / win as f64;
            if left_mean * right_mean < 0.0 && left_mean.abs() > 0.30 && right_mean.abs() > 0.30 {
                let score = left_mean.abs() + right_mean.abs();
                if score > best_score {
                    best_score = score;
                    best_split = Some(x);
                }
            }
        }
    }

    let x_split = best_split.ok_or(CropFallback::NoSplit)?;
    let left_mean: f64 = s[(x_split - win)..x_split].iter().sum::<f64>() / win as f64;
    let left_is_teal = left_mean < 0.0;
    let left_mask = if left_is_teal { &col_teal } else { &col_red };

    // 3. 右侧（被击杀者）区间：跳过斜切角，右侧按固定比例裁掉右头像（不受英雄配色干扰）
    let right_avatar_off = (RIGHT_AVATAR_OFFSET_RATIO * h as f64).round() as usize;
    let chevron_pad = (CHEVRON_RIGHT_PAD_RATIO * h as f64).round() as usize;
    let victim_x0 = (x_split + chevron_pad).min(w.saturating_sub(1));
    let victim_x1 = w.saturating_sub(right_avatar_off);
    if victim_x1 <= victim_x0 + 12 {
        return Err(CropFallback::NarrowWindow);
    }

    // 4. 左侧（击杀者）初步起点：本机黄框条取中间行最右侧黄边，非本机条用相对峰值沿阵营色回扫
    let y_mid0 = (h * 16 / 100).max(4);
    let y_mid1 = h.saturating_sub(y_mid0);
    let y_edge = (h * 12 / 100).clamp(3, 8);

    let mut top_bot_yellow_cols = 0usize;
    let mut both_edge_yellow = vec![false; x_split];
    let mut rightmost_mid_yellow: Option<usize> = None;
    for x in 0..x_split {
        let mut top_y = 0usize;
        let mut bot_y = 0usize;
        for y in 0..y_edge {
            let p = img.get_pixel(x as u32, y as u32);
            if is_yellow(p[0] as i32, p[1] as i32, p[2] as i32) {
                top_y += 1;
            }
        }
        for y in (h.saturating_sub(y_edge))..h {
            let p = img.get_pixel(x as u32, y as u32);
            if is_yellow(p[0] as i32, p[1] as i32, p[2] as i32) {
                bot_y += 1;
            }
        }
        if top_y + bot_y >= 2 {
            top_bot_yellow_cols += 1;
        }
        if top_y >= 1 && bot_y >= 1 {
            both_edge_yellow[x] = true;
        }
        let mut mid_y = 0usize;
        for y in y_mid0..y_mid1 {
            let p = img.get_pixel(x as u32, y as u32);
            if is_yellow(p[0] as i32, p[1] as i32, p[2] as i32) {
                mid_y += 1;
            }
        }
        if mid_y >= 4 {
            rightmost_mid_yellow = Some(x);
        }
    }

    let has_yellow_bar = top_bot_yellow_cols > (h * 80 / 100).max(20) && rightmost_mid_yellow.is_some();
    // 严格本机金框判据：左侧须为我方阵营色、存在竖向黄框边，且其左侧头像框区间内
    // 上下边缘同时命中黄框。免疫敌方金发头像（如 BUG #4 Ed1son）和分散暖色背景噪点。
    let avatar_both_edge_cols = rightmost_mid_yellow.map_or(0, |rx| {
        let x0 = rx.saturating_sub((h as f64 * 2.2).round() as usize);
        (x0..=rx).filter(|&x| both_edge_yellow[x]).count()
    });
    let self_yellow_border = left_is_teal && avatar_both_edge_cols > (h * 45 / 100).max(12);
    let left_pad = (h * 8 / 100).max(3);
    let mut killer_x0 = if has_yellow_bar {
        (rightmost_mid_yellow.unwrap() + left_pad).min(x_split)
    } else {
        let peak = (0..x_split).map(|x| left_mask[x]).max().unwrap_or(0);
        let thresh = ((peak as f64) * 0.40).ceil().max(2.0) as usize;
        let max_gap = (h * 50 / 100).clamp(15, 30);
        let mut x = x_split;
        let mut gap = 0usize;
        let mut start = x_split;
        while x > 0 {
            x -= 1;
            if left_mask[x] >= thresh {
                start = x;
                gap = 0;
            } else {
                gap += 1;
                if gap > max_gap {
                    break;
                }
            }
        }
        (start + left_pad).min(x_split)
    };

    // 5. 纯白高亮前景 8 连通域分析：
    //    - 非本机条将搜索左界向左扩展上限 3×H，兼顾极端亮背景白字回拉与防越界
    //    - 本机黄框条不越过黄边右边界，避免吞进头像
    let min_allowed_x = killer_x0.saturating_sub(h * 3);
    let search_x0 = if has_yellow_bar {
        killer_x0
    } else {
        min_allowed_x
    };
    let y0_cc = (h * 10 / 100).max(3);
    let y1_cc = h.saturating_sub(y0_cc);
    let sh = y1_cc.saturating_sub(y0_cc);
    let sw = x_split.saturating_sub(search_x0);
    if sh == 0 || sw == 0 {
        return Err(CropFallback::NarrowWindow);
    }

    let mut white = vec![false; sh * sw];
    for yy in 0..sh {
        let py = (y0_cc + yy) as u32;
        for xx in 0..sw {
            let px = (search_x0 + xx) as u32;
            let p = img.get_pixel(px, py);
            if is_bright_white(p[0] as i32, p[1] as i32, p[2] as i32) {
                white[yy * sw + xx] = true;
            }
        }
    }

    // (abs_x0, abs_x1, abs_y0, abs_y1, area)
    let mut comps: Vec<(usize, usize, usize, usize, usize)> = Vec::new();
    let mut visited = vec![false; sh * sw];
    let mut queue = VecDeque::new();

    for yy in 0..sh {
        for xx in 0..sw {
            let idx = yy * sw + xx;
            if !white[idx] || visited[idx] {
                continue;
            }
            visited[idx] = true;
            queue.clear();
            queue.push_back((yy, xx));
            let (mut min_x, mut max_x) = (xx, xx);
            let (mut min_y, mut max_y) = (yy, yy);
            let mut area = 0usize;

            while let Some((cy, cx)) = queue.pop_front() {
                area += 1;
                if cx < min_x {
                    min_x = cx;
                }
                if cx > max_x {
                    max_x = cx;
                }
                if cy < min_y {
                    min_y = cy;
                }
                if cy > max_y {
                    max_y = cy;
                }
                for dy in -1isize..=1 {
                    for dx in -1isize..=1 {
                        if dy == 0 && dx == 0 {
                            continue;
                        }
                        let ny = cy as isize + dy;
                        let nx = cx as isize + dx;
                        if ny >= 0 && ny < sh as isize && nx >= 0 && nx < sw as isize {
                            let (ny, nx) = (ny as usize, nx as usize);
                            let nidx = ny * sw + nx;
                            if white[nidx] && !visited[nidx] {
                                visited[nidx] = true;
                                queue.push_back((ny, nx));
                            }
                        }
                    }
                }
            }

            if area >= 6 {
                comps.push((
                    search_x0 + min_x,
                    search_x0 + max_x,
                    y0_cc + min_y,
                    y0_cc + max_y,
                    area,
                ));
            }
        }
    }

    // 定位枪械图标（宽度 >= 0.65×H 的纯白连通块，且靠近 x_split 区域）
    let gun_min_w = (GUN_MIN_WIDTH_RATIO * h as f64).round() as usize;
    let gun_search_min_x = killer_x0.saturating_sub(h);
    let mut gun_left: Option<usize> = None;
    for &(cx0, cx1, _, _, _) in &comps {
        if (cx1 - cx0) >= gun_min_w && cx0 >= gun_search_min_x {
            gun_left = Some(match gun_left {
                Some(prev) => prev.min(cx0),
                None => cx0,
            });
        }
    }

    let gun_pad = (h * 12 / 100).max(4);
    let gl = gun_left.unwrap_or_else(|| x_split.saturating_sub((h * 30 / 100).max(10)));
    let killer_x1 = gl.saturating_sub(gun_pad);

    // 6. 非本机条白字兜底回拉（v2 语义：只向左扩、绝不右移切字）：
    //    - 字符组件只按「白字几何」筛选（高度 ≤0.55×H、上下落在文字区、宽度小于枪械图标），
    //      不再用邻接列的阵营底色否决：实测贴头像的那一段中段底色占比为 0%
    //      （s0/0188 的 x=256..302），用颜色否决会把真字当头像挡掉，链条从第二个字起断开。
    //    - 保留 max_char_gap = 0.45×H 与 3×H 扩展上限。
    if !has_yellow_bar {
        let max_char_h = (0.55 * h as f64).round() as usize;
        let text_y_min = (0.14 * h as f64).round() as usize;
        let text_y_max = (0.86 * h as f64).round() as usize;
        let mut text_comps: Vec<(usize, usize)> = comps
            .iter()
            .filter(|&&(cx0, cx1, cy0, cy1, _)| {
                cx0 >= min_allowed_x
                    && cx1 < gl
                    && (cx1 - cx0) < gun_min_w
                    && (cy1 - cy0) <= max_char_h
                    && cy0 >= text_y_min
                    && cy1 <= text_y_max
            })
            .map(|&(cx0, cx1, _, _, _)| (cx0, cx1))
            .collect();

        // 按右边界降序（从右向左逐字串联）
        text_comps.sort_by(|a, b| b.1.cmp(&a.1));

        let first_max_gap = (0.95 * h as f64).round() as usize;
        let max_char_gap = (0.45 * h as f64).round() as usize;
        let mut chain_left = killer_x0;
        let mut anchor_x = gl;
        let mut started = false;

        for (cx0, cx1) in text_comps {
            if !started {
                if anchor_x.saturating_sub(cx1) <= first_max_gap {
                    started = true;
                    chain_left = chain_left.min(cx0);
                    anchor_x = anchor_x.min(cx0);
                }
            } else if anchor_x.saturating_sub(cx1) <= max_char_gap {
                chain_left = chain_left.min(cx0);
                anchor_x = anchor_x.min(cx0);
            }
        }

        // 只允许向左扩，不允许右移收紧
        if started && chain_left < killer_x0 {
            killer_x0 = chain_left.saturating_sub(left_pad);
        }

        // 7. 窄条件收口（针对基准 killer_x0 本身已落进左头像的少数帧，如 s1/0029）：
        //    同时满足以下 3 个严格条件才把 killer_x0 右移到纯净阵营底色起点 x_clean：
        //    (a) 当前左边缘 1.2×H 区间内的平均中段阵营底色占比 < 30%（说明左边缘压在头像上）
        //    (b) 在该窗口右侧存在连续 3 列中段阵营底色 >= 60% 的起点 x_clean
        //    (c) x_clean 附近存在明显的「空白隔离带」（>= 0.22×H 无白字），
        //        彻底避免把字距仅 3-4px 的中文名（如只对你动真心）误裁。
        if killer_x1 > killer_x0 + 20 {
            let probe_end = (killer_x0 + (1.2 * h as f64).round() as usize).min(killer_x1);
            if probe_end > killer_x0 + 4 {
                let mut sum_ratio = 0.0f64;
                for x in killer_x0..probe_end {
                    sum_ratio += col_mid_team_ratio(img, x, y0_cc, y1_cc, left_is_teal);
                }
                let left_edge_ratio = sum_ratio / (probe_end - killer_x0) as f64;
                if left_edge_ratio < 0.30 {
                    // 找右侧第一处连续 3 列中段阵营底色 >= 60% 的列
                    let mut x_clean: Option<usize> = None;
                    let mut streak = 0usize;
                    for x in killer_x0..killer_x1 {
                        if col_mid_team_ratio(img, x, y0_cc, y1_cc, left_is_teal) >= 0.60 {
                            streak += 1;
                            if streak >= 3 {
                                x_clean = Some(x - 2);
                                break;
                            }
                        } else {
                            streak = 0;
                        }
                    }
                    if let Some(xc) = x_clean {
                        if xc > killer_x0 && xc + 16 < killer_x1 {
                            // 确认 xc 处不是紧挨着的汉字（要求 xc 附近有 >= 0.22×H 的纯无白像素列）
                            let min_gap_cols = (0.22 * h as f64).round() as usize;
                            let check_l = xc.saturating_sub(min_gap_cols);
                            let check_r = (xc + min_gap_cols).min(killer_x1);
                            let mut max_empty_run = 0usize;
                            let mut cur_run = 0usize;
                            for x in check_l..check_r {
                                let mut has_w = false;
                                for y in y0_cc..y1_cc {
                                    let p = img.get_pixel(x as u32, y as u32);
                                    if is_bright_white(p[0] as i32, p[1] as i32, p[2] as i32) {
                                        has_w = true;
                                        break;
                                    }
                                }
                                if !has_w {
                                    cur_run += 1;
                                    if cur_run > max_empty_run {
                                        max_empty_run = cur_run;
                                    }
                                } else {
                                    cur_run = 0;
                                }
                            }
                            if max_empty_run >= min_gap_cols {
                                killer_x0 = xc;
                            }
                        }
                    }
                }
            }
        }
    }

    if killer_x1 <= killer_x0 + 12 {
        return Err(CropFallback::NarrowWindow);
    }

    Ok(KillfeedCrops {
        killer_x0: killer_x0 as u32,
        killer_x1: killer_x1 as u32,
        victim_x0: victim_x0 as u32,
        victim_x1: victim_x1 as u32,
        left_is_teal,
        self_yellow_border,
    })
}

/// 从原槽位图裁剪 [x0, x1) 并在四周填充纯色背景留白，方便 det+rec 稳定检框与识别。
fn extract_padded_crop(
    img: &image::RgbaImage,
    x0: u32,
    x1: u32,
    pad_x: u32,
    pad_y: u32,
    fill_rgb: [u8; 3],
) -> image::RgbaImage {
    let cw = x1.saturating_sub(x0);
    let ch = img.height();
    let mut out = image::RgbaImage::from_pixel(
        cw + pad_x * 2,
        ch + pad_y * 2,
        image::Rgba([fill_rgb[0], fill_rgb[1], fill_rgb[2], 255]),
    );
    for y in 0..ch {
        for x in 0..cw {
            out.put_pixel(x + pad_x, y + pad_y, *img.get_pixel(x0 + x, y));
        }
    }
    out
}

fn rgba_to_bgra(img: &image::RgbaImage) -> Vec<u8> {
    let mut bgra = img.as_raw().clone();
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    bgra
}

fn sanitize_tsv_field(s: &str) -> String {
    s.chars()
        .map(|c| match c {
            '\t' | '\r' | '\n' => ' ',
            _ => c,
        })
        .collect::<String>()
        .trim()
        .to_string()
}

fn recognize_crop_text(
    eng: &tack_ocr::Engine,
    crop: &image::RgbaImage,
    upscale: Option<u32>,
) -> Result<(String, f32), String> {
    let bgra = rgba_to_bgra(crop);
    let res = eng
        .recognize_bgra_with_upscale(&bgra, crop.width(), crop.height(), upscale)
        .map_err(|e| format!("{e}"))?;
    if res.lines.is_empty() {
        return Ok((String::new(), 0.0));
    }
    // 同一侧纯文本通常只有 1 行；若被拆成多块，按 x0 从左到右拼接
    let mut parts: Vec<(f32, &str, f32)> = res
        .lines
        .iter()
        .map(|l| {
            let mut min_x = f32::MAX;
            for q in &l.quads {
                for p in q {
                    min_x = min_x.min(p[0]);
                }
            }
            (min_x, l.text.trim(), l.score)
        })
        .filter(|(_, t, _)| !t.is_empty())
        .collect();
    parts.sort_by(|a, b| a.0.total_cmp(&b.0));
    if parts.is_empty() {
        return Ok((String::new(), 0.0));
    }
    let text = parts
        .iter()
        .map(|(_, t, _)| *t)
        .collect::<Vec<_>>()
        .join("");
    let avg_score = parts.iter().map(|(_, _, s)| *s).sum::<f32>() / parts.len() as f32;
    Ok((text, avg_score))
}

/// 把图像降采样成 GRAY_W×GRAY_H 的灰度块，用于帧间平均绝对差（MAD）。
fn gray_blocks(img: &image::RgbaImage) -> Vec<f32> {
    let (w, h) = (img.width() as usize, img.height() as usize);
    if w == 0 || h == 0 {
        return vec![0.0; GRAY_W * GRAY_H];
    }
    let mut sum = vec![0f64; GRAY_W * GRAY_H];
    let mut cnt = vec![0u32; GRAY_W * GRAY_H];
    for y in 0..h {
        let by = y * GRAY_H / h;
        for x in 0..w {
            let bx = x * GRAY_W / w;
            let p = img.get_pixel(x as u32, y as u32);
            let luma = 0.299 * p[0] as f64 + 0.587 * p[1] as f64 + 0.114 * p[2] as f64;
            let i = by * GRAY_W + bx;
            sum[i] += luma;
            cnt[i] += 1;
        }
    }
    (0..GRAY_W * GRAY_H)
        .map(|i| if cnt[i] == 0 { 0.0 } else { (sum[i] / cnt[i] as f64) as f32 })
        .collect()
}

/// 两个灰度块的平均绝对差（0-1）；长度不一致视为「完全不像」（INFINITY 而不是 1.0，
/// 否则 --dedup-max 1.0 会把「不可比」也当成「相同」直接复用上一帧）。
fn mad(a: &[f32], b: &[f32]) -> f32 {
    if a.len() != b.len() || a.is_empty() {
        return f32::INFINITY;
    }
    let mut acc = 0f64;
    for i in 0..a.len() {
        acc += (a[i] - b[i]).abs() as f64;
    }
    (acc / a.len() as f64 / 255.0) as f32
}

/// 上一帧的识别结果与灰度块：去重命中时直接复用，不再推理。
struct FrameCache {
    /// 所属槽位（取父目录，槽位之间互不相干）
    group: PathBuf,
    gray: Vec<f32>,
    /// 该帧识别到的行（TSV 的 i/坐标/score/text 原文，逐行）
    lines: Vec<String>,
    /// 开启 --structured 且命中先切后识时缓存该帧的结构化行
    structured: Option<String>,
    /// 开启 --with-marker 时缓存该帧的行首金框分值
    marker: Option<f64>,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut images: Vec<PathBuf> = Vec::new();
    let mut models: Option<PathBuf> = None;
    let mut list: Option<PathBuf> = None;
    let mut debug_crop: Option<PathBuf> = None;
    let mut quiet = false;
    let mut marker: Option<f64> = None;
    let mut with_marker: Option<f64> = None;
    let mut prefilter = true;
    let mut dedup = true;
    let mut crop_mode = true;
    let mut structured_mode = false;
    let mut upscale_opt: Option<u32> = None;
    let mut prefilter_min = 0.06f64;
    let mut prefilter_yellow = 0.01f64;
    let mut dedup_max = 0.012f64;

    while let Some(a) = args.next() {
        match a.as_str() {
            "--quiet" | "-q" => quiet = true,
            "--no-prefilter" => prefilter = false,
            "--no-dedup" => dedup = false,
            "--no-crop" => crop_mode = false,
            "--structured" => structured_mode = true,
            "--upscale" => match args.next().and_then(|s| s.parse::<u32>().ok()) {
                Some(u @ (0 | 2 | 3 | 4)) => upscale_opt = Some(u),
                _ => {
                    eprintln!("--upscale 需要 0、2、3 或 4");
                    std::process::exit(2);
                }
            },
            "--debug-crop" => {
                debug_crop = args.next().map(PathBuf::from);
                if debug_crop.is_none() {
                    eprintln!("--debug-crop 缺少目录参数");
                    std::process::exit(2);
                }
            }
            "--prefilter-min" => match args.next().and_then(|s| s.parse::<f64>().ok()) {
                Some(x) if (0.0..=1.0).contains(&x) => prefilter_min = x,
                _ => {
                    eprintln!("--prefilter-min 需要 0-1 的比例");
                    std::process::exit(2);
                }
            },
            "--prefilter-yellow" => match args.next().and_then(|s| s.parse::<f64>().ok()) {
                Some(x) if (0.0..=1.0).contains(&x) => prefilter_yellow = x,
                _ => {
                    eprintln!("--prefilter-yellow 需要 0-1 的比例");
                    std::process::exit(2);
                }
            },
            "--dedup-max" => match args.next().and_then(|s| s.parse::<f64>().ok()) {
                // 不含 1.0：mad <= 1.0 恒真，等于「第一帧之后全部复用」，用户以为的
                // 「什么都不过滤」其实是「只推理一帧」。要关去重用 --no-dedup。
                Some(x) if x > 0.0 && x < 1.0 => dedup_max = x,
                _ => {
                    eprintln!("--dedup-max 需要 (0,1) 之间的比例（关去重用 --no-dedup）");
                    std::process::exit(2);
                }
            },
            "--models" => {
                models = args.next().map(PathBuf::from);
                if models.is_none() {
                    eprintln!("--models 缺少参数");
                    std::process::exit(2);
                }
            }
            "--marker" => {
                let v = args.next();
                match v.as_deref().and_then(|s| s.parse::<f64>().ok()) {
                    Some(x) if x > 0.0 && x <= 1.0 => marker = Some(x),
                    _ => {
                        eprintln!("--marker 需要一个 (0,1] 的比例，例如 --marker 0.5");
                        std::process::exit(2);
                    }
                }
            }
            "--with-marker" => {
                let v = args.next();
                match v.as_deref().and_then(|s| s.parse::<f64>().ok()) {
                    Some(x) if x > 0.0 && x <= 1.0 => with_marker = Some(x),
                    _ => {
                        eprintln!("--with-marker 需要一个 (0,1] 的比例，例如 --with-marker 0.5");
                        std::process::exit(2);
                    }
                }
            }
            "--list" => {
                list = args.next().map(PathBuf::from);
                if list.is_none() {
                    eprintln!("--list 缺少参数");
                    std::process::exit(2);
                }
            }
            "-h" | "--help" => {
                usage();
                return;
            }
            _ => images.push(PathBuf::from(a)),
        }
    }

    if let Some(ref d) = debug_crop {
        if let Err(e) = std::fs::create_dir_all(d) {
            eprintln!("创建 --debug-crop 目录失败 {}: {e}", d.display());
            std::process::exit(2);
        }
    }

    if let Some(l) = list {
        let bytes = match std::fs::read(&l) {
            Ok(b) => b,
            Err(e) => {
                eprintln!("打开列表失败 {}: {e}", l.display());
                std::process::exit(2);
            }
        };
        // PowerShell 5.1 的 Out-File / `>` 默认写 UTF-16LE：按 UTF-8 读会把每一行都变成
        // 空串并静默丢光所有帧（最后只打印用法）。这里认 BOM 并给出明确错误。
        if bytes.starts_with(&[0xFF, 0xFE]) || bytes.starts_with(&[0xFE, 0xFF]) {
            eprintln!(
                "列表是 UTF-16 编码，kfocr 只认 UTF-8: {} (PowerShell 用 Set-Content -Encoding utf8) ",
                l.display()
            );
            std::process::exit(2);
        }
        let text = String::from_utf8_lossy(&bytes);
        let text = text.trim_start_matches('\u{feff}');
        let mut seen = std::collections::HashSet::new();
        for (n, raw) in text.lines().enumerate() {
            // 只剥行尾 \r 和行首 BOM：NTFS 允许路径末尾带空格，trim() 会把这类路径改坏
            let p = raw.trim_end_matches('\r').trim_start_matches('\u{feff}');
            if p.trim().is_empty() {
                continue;
            }
            let path = PathBuf::from(p);
            // 重复路径会让同一帧结果被去重分支重放一遍，同一 (slot,t) 出两条同文本行，
            // 事件重建会把一次击杀算成两次；读列表时就保序去重。
            if seen.insert(path.clone()) {
                images.push(path);
            } else {
                eprintln!("[warn] 列表第 {} 行重复，已忽略: {}", n + 1, p);
            }
        }
    }

    // 兼容旧用法：kfocr <图片> <模型目录>
    if models.is_none() && images.len() == 2 && images[1].is_dir() {
        models = images.pop();
    }

    if images.is_empty() {
        usage();
        std::process::exit(2);
    }

    // 参数互斥：两者不能同时使用
    if marker.is_some() && with_marker.is_some() {
        eprintln!("--marker 与 --with-marker 不能同时使用 (前者只算金框，后者在 OCR 同趟顺手算) ");
        std::process::exit(2);
    }

    // --marker：纯像素采样，不加载模型
    if let Some(fraction) = marker {
        let stdout = std::io::stdout();
        let mut out = BufWriter::new(stdout.lock());
        for img_path in &images {
            match image::open(img_path) {
                Ok(img) => {
                    let rgba = img.to_rgba8();
                    let score = marker_score(&rgba, fraction, 3);
                    // 分值与路径分开两个字段，且分值在前：路径允许含 TAB，消费方只切前两段
                    let _ = writeln!(out, "M\t{score:.3}\t{}", img_path.display());
                }
                Err(e) => eprintln!("[skip] {}: {e}", img_path.display()),
            }
        }
        let _ = out.flush();
        return;
    }

    let models = models
        .or_else(|| {
            std::env::var_os("TACK_OCR_MODELS")
                .map(PathBuf::from)
                .filter(|p| !p.as_os_str().is_empty())
        })
        .unwrap_or_else(|| {
            eprintln!("找不到 OCR 模型目录：请用 --models <目录> 指定，或设置环境变量 TACK_OCR_MODELS。");
            eprintln!("  目录里需要 det.rten / rec.rten / ppocrv6_dict.txt (PP-OCRv6 Small, Apache-2.0)。");
            std::process::exit(2);
        });

    if !models.is_dir() {
        eprintln!("OCR 模型目录不存在：{}", models.display());
        std::process::exit(2);
    }

    // is_dir() 只证明目录存在。懒加载下，如果整块都是空槽，Engine::load 一次都不会被调用：
    // 模型缺文件时进程会正常 exit 0、一行输出都没有，上游只会报「无法自动判定本机 ID」，
    // 把「模型缺文件」这个真因完全盖住。这里只做 is_file() 预检，mmap/反序列化仍然懒加载。
    for name in ["det.rten", "rec.rten", "ppocrv6_dict.txt"] {
        let path = models.join(name);
        if !path.is_file() {
            eprintln!("OCR 模型缺失：{}", path.display());
            std::process::exit(2);
        }
    }

    // 懒加载模型：全空槽分块（如买枪阶段）跳过全部推理时，完全免去模型加载开销
    let mut engine: Option<tack_ocr::Engine> = None;

    let batch = images.len() > 1;
    let stdout = std::io::stdout();
    let mut out = BufWriter::new(stdout.lock());

    let mut skipped_empty = 0usize;
    let mut skipped_dup = 0usize;
    let mut recognized = 0usize;
    let mut crop_stats = CropStats::default();
    let mut failed = 0usize;
    let mut cache: Option<FrameCache> = None;

    let t_all = Instant::now();
    for (img_idx, img_path) in images.iter().enumerate() {
        if batch {
            // 分组标记，脚本按它切分每张图的结果
            let _ = writeln!(out, "F\t{}", img_path.display());
        }

        let img = match image::open(img_path) {
            Ok(i) => i,
            Err(e) => {
                failed += 1;
                eprintln!("[skip] {}: {e}", img_path.display());
                continue;
            }
        };
        let rgba = img.to_rgba8();
        let (w, h) = (rgba.width(), rgba.height());

        // 槽位 = 父目录。槽位切换时上一帧的缓存一定不能用（不同 ROI，内容不相干）。
        let group = img_path.parent().unwrap_or(Path::new("")).to_path_buf();
        let same_group = cache.as_ref().is_some_and(|c| c.group == group);

        // ① 帧间去重：先算降采样灰度块，够像就复用上一帧结果，省掉一次推理。
        let gray = gray_blocks(&rgba);
        if dedup && same_group {
            if let Some(c) = cache.as_ref() {
                let d = mad(&gray, &c.gray);
                if d <= dedup_max as f32 {
                    skipped_dup += 1;
                    for line in &c.lines {
                        let _ = writeln!(out, "{line}");
                    }
                    if let Some(ref sline) = c.structured {
                        let _ = writeln!(out, "{sline}");
                    }
                    if !c.lines.is_empty() {
                        if let Some(sc) = c.marker {
                            let _ = writeln!(out, "M\t{sc:.3}\t{}", img_path.display());
                        }
                    }
                    // 保留最初实际推理那一帧的 gray 作为基准，避免慢速渐变产生链式漂移
                    continue;
                }
            }
        }

        // ② 前置过滤：屏幕上根本没有击杀条就不必推理（使用与 HEAD 一致的严格阈值）。
        let feat = analyze(&rgba);
        if prefilter && feat.is_empty(prefilter_min, prefilter_yellow) {
            skipped_empty += 1;
            cache = Some(FrameCache { group, gray, lines: Vec::new(), structured: None, marker: None });
            continue;
        }

        let frame_marker = with_marker.map(|frac| marker_score(&rgba, frac, 3));

        let eng = engine.get_or_insert_with(|| {
            let t0 = Instant::now();
            match tack_ocr::Engine::load(&models) {
                Ok(loaded) => {
                    eprintln!(
                        "[load] {:.0}ms  models={} images={}",
                        t0.elapsed().as_secs_f64() * 1e3,
                        models.display(),
                        images.len()
                    );
                    loaded
                }
                Err(e) => {
                    // 别用 expect：panic 只会打印 Debug 的枚举名（如 ResourceMissing），
                    // 调用方从 stderr 里看不出是哪个模型文件出了问题。
                    eprintln!("加载模型失败 {}: {e}", models.display());
                    std::process::exit(2);
                }
            }
        });

        let t1 = Instant::now();
        let mut lines: Vec<String> = Vec::new();
        let mut structured_line: Option<String> = None;
        let mut used_crop = false;

        // crop_mode 下默认 upscale=2（实测提速 ~1.7× 且不掉精度）；--no-crop 默认 None（保持旧版逐字节兼容）
        // 空字符串环境变量视为未设置，避免意外退回 3×
        let has_env_upscale = std::env::var_os("TACK_OCR_UPSCALE").is_some_and(|v| !v.is_empty());
        let effective_upscale = if let Some(u) = upscale_opt {
            Some(u)
        } else if crop_mode && !has_env_upscale {
            Some(2)
        } else {
            None
        };

        // ③ 先切后识：成功定位左右文本区时，分别识别 killer 与 victim 并合并输出；
        //    若无法定位（如自杀/爆能器同色条），自动回退整图识别。
        if crop_mode {
            match segment_killfeed(&rgba) {
                Ok(crops) => {
                    let teal_bg = [95u8, 175u8, 162u8];
                    let red_bg = [225u8, 102u8, 82u8];
                    let (k_bg, v_bg) = if crops.left_is_teal {
                        (teal_bg, red_bg)
                    } else {
                        (red_bg, teal_bg)
                    };
                    let pad_x = (h / 5).clamp(6, 14);
                    let pad_y = (h / 8).clamp(4, 10);

                    let k_img = extract_padded_crop(&rgba, crops.killer_x0, crops.killer_x1, pad_x, pad_y, k_bg);
                    let v_img = extract_padded_crop(&rgba, crops.victim_x0, crops.victim_x1, pad_x, pad_y, v_bg);

                    if let Some(ref d) = debug_crop {
                        let stem = img_path
                            .file_stem()
                            .and_then(|s| s.to_str())
                            .unwrap_or("frame");
                        let _ = k_img.save(d.join(format!("{img_idx:04}_{stem}_killer.png")));
                        let _ = v_img.save(d.join(format!("{img_idx:04}_{stem}_victim.png")));
                    }

                    match (
                        recognize_crop_text(eng, &k_img, effective_upscale),
                        recognize_crop_text(eng, &v_img, effective_upscale),
                    ) {
                        (Ok((k_txt, k_sc)), Ok((v_txt, v_sc))) => {
                            used_crop = true;
                            crop_stats.hit += 1;
                            let k_clean = sanitize_tsv_field(&k_txt);
                            let v_clean = sanitize_tsv_field(&v_txt);
                            let combined = match (k_clean.is_empty(), v_clean.is_empty()) {
                                (false, false) => format!("{k_clean} {v_clean}"),
                                (false, true) => k_clean.clone(),
                                (true, false) => v_clean.clone(),
                                (true, true) => String::new(),
                            };
                            if !combined.is_empty() {
                                let score = if k_sc > 0.0 && v_sc > 0.0 {
                                    (k_sc + v_sc) * 0.5
                                } else {
                                    k_sc.max(v_sc)
                                };
                                let row = format!(
                                    "0\t{:.1}\t{:.1}\t{:.1}\t{:.1}\t{:.3}\t{}",
                                    0.0f32,
                                    h as f32,
                                    crops.killer_x0 as f32,
                                    crops.victim_x1 as f32,
                                    score,
                                    combined
                                );
                                let _ = writeln!(out, "{row}");
                                lines.push(row);
                                if structured_mode {
                                    let team = if crops.left_is_teal { "ally" } else { "enemy" };
                                    let yb = if crops.self_yellow_border { 1 } else { 0 };
                                    let sline = format!("S\t{team}\t{yb}\t{k_clean}\t{v_clean}");
                                    let _ = writeln!(out, "{sline}");
                                    structured_line = Some(sline);
                                }
                            }
                        }
                        (Err(e), _) | (_, Err(e)) => {
                            crop_stats.fb_ocr_err += 1;
                            eprintln!("[warn] 先切后识失败，回退整图 {}: {e}", img_path.display());
                        }
                    }
                }
                Err(CropFallback::NoSplit) => crop_stats.fb_no_split += 1,
                Err(CropFallback::NarrowWindow) => crop_stats.fb_narrow += 1,
            }
        }

        if !used_crop {
            let bgra = rgba_to_bgra(&rgba);
            let res = match eng.recognize_bgra_with_upscale(&bgra, w, h, upscale_opt) {
                Ok(r) => r,
                Err(e) => {
                    failed += 1;
                    eprintln!("[skip] {}: {e}", img_path.display());
                    continue;
                }
            };
            for (i, line) in res.lines.iter().enumerate() {
                let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
                for q in &line.quads {
                    for p in q {
                        x0 = x0.min(p[0]);
                        y0 = y0.min(p[1]);
                        x1 = x1.max(p[0]);
                        y1 = y1.max(p[1]);
                    }
                }
                // TSV：i \t y0 \t y1 \t x0 \t x1 \t score \t text
                let row = format!(
                    "{i}\t{y0:.1}\t{y1:.1}\t{x0:.1}\t{x1:.1}\t{:.3}\t{}",
                    line.score, line.text
                );
                let _ = writeln!(out, "{row}");
                lines.push(row);
            }
        }

        if !quiet {
            eprintln!(
                "[ocr] {:.0}ms  mode={}  lines={}  {}x{}  {}",
                t1.elapsed().as_secs_f64() * 1e3,
                if used_crop { "crop" } else { "full" },
                lines.len(),
                w,
                h,
                img_path.display()
            );
        }
        recognized += 1;

        if !lines.is_empty() {
            if let Some(sc) = frame_marker {
                let _ = writeln!(out, "M\t{sc:.3}\t{}", img_path.display());
            }
        }
        cache = Some(FrameCache { group, gray, lines, structured: structured_line, marker: frame_marker });
    }
    let _ = out.flush();

    let el = t_all.elapsed().as_secs_f64();
    if batch {
        if !quiet {
            eprintln!(
                "[batch] {} 张 {:.1}s 均值 {:.1}ms/张",
                images.len(),
                el,
                el * 1e3 / images.len() as f64
            );
        }
        // 过滤统计不受 --quiet 影响：格式与 scripts/highlight.mjs 正则严格对齐
        if skipped_empty > 0 || skipped_dup > 0 {
            eprintln!(
                "[filter] 推理 {} 张  跳过 {} 张（空槽 {} / 帧间重复 {}）  均值 {:.1}ms/张（按全量算）",
                recognized,
                skipped_empty + skipped_dup,
                skipped_empty,
                skipped_dup,
                el * 1e3 / images.len() as f64
            );
        }
        if crop_mode && recognized > 0 {
            eprintln!(
                "[crop] 命中 {} 回退 {}（无跳变 {} / 窗口过窄 {} / 异常 {}）",
                crop_stats.hit,
                crop_stats.fallback_total(),
                crop_stats.fb_no_split,
                crop_stats.fb_narrow,
                crop_stats.fb_ocr_err
            );
        }
        // 读取/识别失败既不算「推理」也不算「跳过」：单独报一行，别让三个数加起来对不上总数
        if failed > 0 {
            eprintln!("[filter] 读取/识别失败 {} 张", failed);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEAL_PX: image::Rgba<u8> = image::Rgba([95, 175, 162, 255]);
    const RED_PX: image::Rgba<u8> = image::Rgba([225, 102, 82, 255]);
    const YELLOW_PX: image::Rgba<u8> = image::Rgba([235, 225, 110, 255]);
    const WHITE_PX: image::Rgba<u8> = image::Rgba([245, 245, 245, 255]);
    const GRAY_PX: image::Rgba<u8> = image::Rgba([80, 80, 80, 255]);

    fn fill_rect(
        img: &mut image::RgbaImage,
        x0: u32,
        y0: u32,
        x1: u32,
        y1: u32,
        px: image::Rgba<u8>,
    ) {
        let w = img.width();
        let h = img.height();
        for y in y0.min(h)..y1.min(h) {
            for x in x0.min(w)..x1.min(w) {
                img.put_pixel(x, y, px);
            }
        }
    }

    /// 构造标准 760×50 合成击杀条：左阵营色 + 右阵营色 + 白字杀手 + 宽白枪械块 + 白字受害者
    fn make_killfeed_image(left_is_teal: bool, left_border_mode: &str) -> image::RgbaImage {
        let mut img = image::RgbaImage::from_pixel(760, 50, GRAY_PX);
        let (left_px, right_px) = if left_is_teal {
            (TEAL_PX, RED_PX)
        } else {
            (RED_PX, TEAL_PX)
        };
        let split_x = 460u32;
        fill_rect(&mut img, 180, 0, split_x, 50, left_px);
        fill_rect(&mut img, split_x, 0, 760, 50, right_px);

        // 左头像区域（180..250）
        match left_border_mode {
            // 本机黄框：上下边缘都有黄色，中间右侧有黄竖边
            "both_edges" => {
                fill_rect(&mut img, 180, 0, 250, 4, YELLOW_PX);
                fill_rect(&mut img, 180, 46, 250, 50, YELLOW_PX);
                fill_rect(&mut img, 246, 0, 250, 50, YELLOW_PX);
            }
            // 仅顶部单侧暖黄（模拟天空/墙面误入上边缘）
            "top_only" => {
                fill_rect(&mut img, 180, 0, 250, 4, YELLOW_PX);
            }
            // 敌方金发头像：只在中间行大面积发黄，上下边缘无黄边
            "blond_face" => {
                fill_rect(&mut img, 190, 12, 240, 38, YELLOW_PX);
            }
            _ => {}
        }

        // 模拟杀手白字（两个窄字块，高度 20）
        fill_rect(&mut img, 270, 15, 286, 35, WHITE_PX);
        fill_rect(&mut img, 292, 15, 308, 35, WHITE_PX);
        // 模拟枪械图标（宽 52 >= 0.65 * 50 = 33，靠近 split_x 左侧）
        fill_rect(&mut img, 390, 18, 442, 32, WHITE_PX);
        // 模拟受害者白字
        fill_rect(&mut img, 490, 15, 510, 35, WHITE_PX);
        fill_rect(&mut img, 516, 15, 536, 35, WHITE_PX);
        img
    }

    #[test]
    fn color_predicates_classify_expected_pixels() {
        assert!(is_teal_strict(95, 175, 162));
        assert!(!is_teal_strict(225, 102, 82));
        assert!(is_red_strict(200, 60, 60));
        assert!(!is_red_strict(95, 175, 162));
        assert!(is_yellow(235, 225, 110));
        assert!(!is_yellow(240, 240, 240));
        assert!(is_teal_band(136, 152, 121));
        assert!(is_red_band(238, 103, 84));
        assert!(!is_teal_band(235, 225, 110));
        assert!(!is_red_band(235, 225, 110));
    }

    #[test]
    fn feat_empty_detection_respects_color_and_yellow_fallback() {
        let blank = image::RgbaImage::from_pixel(760, 50, GRAY_PX);
        assert!(analyze(&blank).is_empty(0.06, 0.01));

        let bar = make_killfeed_image(true, "none");
        assert!(!analyze(&bar).is_empty(0.06, 0.01));

        let mut yellow_only = image::RgbaImage::from_pixel(760, 50, GRAY_PX);
        fill_rect(&mut yellow_only, 0, 0, 60, 50, YELLOW_PX);
        assert!(!analyze(&yellow_only).is_empty(0.06, 0.01));
    }

    #[test]
    fn marker_score_only_samples_left_fraction() {
        let blank = image::RgbaImage::from_pixel(200, 50, GRAY_PX);
        assert_eq!(marker_score(&blank, 0.5, 3), 0.0);

        let mut left_y = image::RgbaImage::from_pixel(200, 50, GRAY_PX);
        fill_rect(&mut left_y, 0, 0, 50, 50, YELLOW_PX);
        assert!(marker_score(&left_y, 0.5, 3) > 40.0);

        let mut right_y = image::RgbaImage::from_pixel(200, 50, GRAY_PX);
        fill_rect(&mut right_y, 120, 0, 200, 50, YELLOW_PX);
        assert_eq!(marker_score(&right_y, 0.5, 3), 0.0);
    }

    #[test]
    fn mad_and_gray_blocks_behave_as_expected() {
        let a = image::RgbaImage::from_pixel(128, 32, image::Rgba([20, 20, 20, 255]));
        let b = image::RgbaImage::from_pixel(128, 32, image::Rgba([220, 220, 220, 255]));
        let ga = gray_blocks(&a);
        let gb = gray_blocks(&b);
        assert_eq!(mad(&ga, &ga), 0.0);
        assert!(mad(&ga, &gb) > 0.5);
        assert_eq!(mad(&ga, &[0.0; 3]), f32::INFINITY);
    }

    #[test]
    fn segment_killfeed_ally_with_yellow_border() {
        let img = make_killfeed_image(true, "both_edges");
        let crops = segment_killfeed(&img).expect("should segment ally self kill");
        assert!(crops.left_is_teal);
        assert!(crops.self_yellow_border);
        assert!(crops.killer_x0 >= 246 && crops.killer_x1 <= 390);
        assert!(crops.victim_x0 >= 460 && crops.victim_x1 <= 650);
    }

    #[test]
    fn segment_killfeed_ally_rejects_top_only_yellow() {
        let img = make_killfeed_image(true, "top_only");
        let crops = segment_killfeed(&img).expect("should segment ally kill");
        assert!(crops.left_is_teal);
        assert!(!crops.self_yellow_border);
    }

    #[test]
    fn segment_killfeed_ally_rejects_scattered_edge_yellow_without_vertical_bar() {
        let mut img = make_killfeed_image(true, "none");
        // 在 0..x_split 上下边缘散布 > 23 列黄噪点，但中间无竖向黄框边
        fill_rect(&mut img, 260, 0, 295, 2, YELLOW_PX);
        fill_rect(&mut img, 260, 48, 295, 50, YELLOW_PX);
        let crops = segment_killfeed(&img).expect("should segment ally kill");
        assert!(crops.left_is_teal);
        assert!(!crops.self_yellow_border);
    }

    #[test]
    fn segment_killfeed_enemy_with_blond_avatar_is_not_self() {
        let img = make_killfeed_image(false, "blond_face");
        let crops = segment_killfeed(&img).expect("should segment enemy kill");
        assert!(!crops.left_is_teal);
        assert!(!crops.self_yellow_border);

        let img_both = make_killfeed_image(false, "both_edges");
        let crops_both = segment_killfeed(&img_both).expect("should segment enemy kill");
        assert!(!crops_both.left_is_teal);
        assert!(!crops_both.self_yellow_border);
    }

    #[test]
    fn segment_killfeed_fallbacks_for_no_split_and_tiny_image() {
        let same_color = image::RgbaImage::from_pixel(760, 50, TEAL_PX);
        assert!(matches!(segment_killfeed(&same_color), Err(CropFallback::NoSplit)));

        let tiny = image::RgbaImage::from_pixel(80, 16, TEAL_PX);
        assert!(matches!(
            segment_killfeed(&tiny),
            Err(CropFallback::NarrowWindow)
        ));
    }

    #[test]
    fn sanitize_tsv_field_strips_control_delimiters() {
        assert_eq!(sanitize_tsv_field(" a\tb\r\nc "), "a b  c");
    }
}
