use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::io::Cursor;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ReliefError {
    #[error("Invalid dimensions: {0}x{1}")]
    InvalidDimensions(usize, usize),
    #[error("Failed to decode image: {0}")]
    ImageDecode(String),
}

/// Native 32-bit floating point 2D heightfield (normalized 0.0..=1.0 before Z scaling).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Heightfield {
    pub width: usize,
    pub height: usize,
    pub size_x_mm: f64,
    pub size_y_mm: f64,
    /// Row-major `height * width` values, typically in `0.0..=1.0` (or physical Z mm when composed).
    pub data: Vec<f32>,
}

impl Heightfield {
    pub fn new_zero(width: usize, height: usize, size_x_mm: f64, size_y_mm: f64) -> Result<Self, ReliefError> {
        if width == 0 || height == 0 {
            return Err(ReliefError::InvalidDimensions(width, height));
        }
        Ok(Self {
            width,
            height,
            size_x_mm,
            size_y_mm,
            data: vec![0.0; width * height],
        })
    }

    #[inline]
    pub fn get(&self, x: usize, y: usize) -> f32 {
        self.data[y * self.width + x]
    }

    #[inline]
    pub fn set(&mut self, x: usize, y: usize, val: f32) {
        self.data[y * self.width + x] = val;
    }

    /// Bilinear sample at physical coordinates `(x_mm, y_mm)` in `[0, size_x_mm] x [0, size_y_mm]`.
    pub fn sample_mm(&self, x_mm: f64, y_mm: f64) -> f32 {
        let u = (x_mm / self.size_x_mm.max(1e-6)).clamp(0.0, 1.0) * (self.width - 1) as f64;
        let v = (y_mm / self.size_y_mm.max(1e-6)).clamp(0.0, 1.0) * (self.height - 1) as f64;
        let x0 = (u.floor() as usize).min(self.width - 1);
        let y0 = (v.floor() as usize).min(self.height - 1);
        let x1 = (x0 + 1).min(self.width - 1);
        let y1 = (y0 + 1).min(self.height - 1);
        let fx = (u - x0 as f64) as f32;
        let fy = (v - y0 as f64) as f32;

        let a = self.get(x0, y0);
        let b = self.get(x1, y0);
        let c = self.get(x0, y1);
        let d = self.get(x1, y1);
        let top = a + (b - a) * fx;
        let bot = c + (d - c) * fx;
        top + (bot - top) * fy
    }

    /// Load a PNG image preserving full 16-bit grayscale precision (65,536 Z levels — zero terracing!).
    /// Falls back cleanly to 8-bit grayscale/RGB/RGBA or TIFF/JPEG via `image`.
    pub fn from_image_bytes(
        bytes: &[u8],
        size_x_mm: f64,
        size_y_mm: f64,
    ) -> Result<Self, ReliefError> {
        // Attempt direct 16-bit-preserving PNG decode first
        if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            let decoder = png::Decoder::new(Cursor::new(bytes));
            if let Ok(mut reader) = decoder.read_info() {
                let mut buf = vec![0u8; reader.output_buffer_size()];
                if let Ok(info) = reader.next_frame(&mut buf) {
                    let w = info.width as usize;
                    let h = info.height as usize;
                    let mut data = vec![0.0f32; w * h];
                    let raw = &buf[..info.buffer_size()];
                    match (info.color_type, info.bit_depth) {
                        (png::ColorType::Grayscale, png::BitDepth::Sixteen) => {
                            for y in 0..h {
                                let dst_y = h - 1 - y; // Flip image Y so row 0 = CNC front (bottom of image)
                                for x in 0..w {
                                    let i = y * w + x;
                                    let v = u16::from_be_bytes([raw[2 * i], raw[2 * i + 1]]);
                                    data[dst_y * w + x] = v as f32 / 65535.0;
                                }
                            }
                            return Ok(Self { width: w, height: h, size_x_mm, size_y_mm, data });
                        }
                        (png::ColorType::GrayscaleAlpha, png::BitDepth::Sixteen) => {
                            for y in 0..h {
                                let dst_y = h - 1 - y;
                                for x in 0..w {
                                    let i = y * w + x;
                                    let v = u16::from_be_bytes([raw[4 * i], raw[4 * i + 1]]);
                                    data[dst_y * w + x] = v as f32 / 65535.0;
                                }
                            }
                            return Ok(Self { width: w, height: h, size_x_mm, size_y_mm, data });
                        }
                        (png::ColorType::Rgb, png::BitDepth::Sixteen) => {
                            for y in 0..h {
                                let dst_y = h - 1 - y;
                                for x in 0..w {
                                    let i = y * w + x;
                                    let r = u16::from_be_bytes([raw[6 * i], raw[6 * i + 1]]) as f32;
                                    let g = u16::from_be_bytes([raw[6 * i + 2], raw[6 * i + 3]]) as f32;
                                    let b = u16::from_be_bytes([raw[6 * i + 4], raw[6 * i + 5]]) as f32;
                                    data[dst_y * w + x] = (0.299 * r + 0.587 * g + 0.114 * b) / 65535.0;
                                }
                            }
                            return Ok(Self { width: w, height: h, size_x_mm, size_y_mm, data });
                        }
                        _ => {} // fall through to general decoder
                    }
                }
            }
        }

        let img = image::load_from_memory(bytes)
            .map_err(|e| ReliefError::ImageDecode(e.to_string()))?;
        let luma16 = img.to_luma16();
        let (w, h) = (luma16.width() as usize, luma16.height() as usize);
        let raw_luma = luma16.as_raw();
        let mut data = vec![0.0f32; w * h];
        for y in 0..h {
            let dst_y = h - 1 - y;
            for x in 0..w {
                data[dst_y * w + x] = raw_luma[y * w + x] as f32 / 65535.0;
            }
        }
        Ok(Self {
            width: w,
            height: h,
            size_x_mm,
            size_y_mm,
            data,
        })
    }

    /// Edge-preserving separable bilateral smoothing to eliminate 8-bit terracing while keeping crisp relief ridges.
    pub fn smooth_bilateral(&self, iterations: usize, sigma_range: f32) -> Self {
        if iterations == 0 {
            return self.clone();
        }
        let mut curr = self.data.clone();
        let mut next = vec![0.0f32; curr.len()];
        let w = self.width;
        let h = self.height;
        let inv_2sig2 = 1.0 / (2.0 * sigma_range.max(0.01) * sigma_range.max(0.01));

        for _ in 0..iterations {
            next.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
                let y0 = y.saturating_sub(1);
                let y1 = (y + 1).min(h - 1);
                for x in 0..w {
                    let c = curr[y * w + x];
                    let x0 = x.saturating_sub(1);
                    let x1 = (x + 1).min(w - 1);
                    let mut sum = 0.0f32;
                    let mut wsum = 0.0f32;
                    for ny in y0..=y1 {
                        for nx in x0..=x1 {
                            let v = curr[ny * w + nx];
                            let d = v - c;
                            let spatial = if nx == x && ny == y { 2.0 } else { 1.0 };
                            let weight = spatial * (-d * d * inv_2sig2).exp();
                            sum += v * weight;
                            wsum += weight;
                        }
                    }
                    row[x] = sum / wsum.max(1e-6);
                }
            });
            std::mem::swap(&mut curr, &mut next);
        }

        Self {
            width: w,
            height: h,
            size_x_mm: self.size_x_mm,
            size_y_mm: self.size_y_mm,
            data: curr,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BlendMode {
    MergeHigh,
    MergeLow,
    Add,
    Subtract,
    Multiply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReliefModifiers {
    pub z_height_mm: f64,
    pub z_offset_mm: f64,
    pub invert: bool,
    /// Clip dark pixels below this threshold (0.0..=0.5) to flat zero-plane (eliminates background air-cutting)
    pub black_clip: f32,
    pub white_clip: f32,
    pub smooth_iterations: usize,
    /// Percentage of border width to gently fade into a frame/dish (0.0..=0.4)
    pub edge_fade_pct: f32,
    /// Optional concave dish / convex dome modifier (positive = dome, negative = dish)
    pub dome_dish_mm: f64,
}

impl Default for ReliefModifiers {
    fn default() -> Self {
        Self {
            z_height_mm: 12.0,
            z_offset_mm: 0.0,
            invert: false,
            black_clip: 0.02,
            white_clip: 1.0,
            smooth_iterations: 1,
            edge_fade_pct: 0.04,
            dome_dish_mm: 0.0,
        }
    }
}

/// Compose a normalized heightfield into physical Z-coordinates in millimeters relative to top of stock (`Z <= 0.0`).
/// `0.0` = top of stock, `-z_height_mm` = deepest carved floor.
pub fn apply_relief_modifiers(source: &Heightfield, mods: &ReliefModifiers) -> Heightfield {
    let smoothed = source.smooth_bilateral(mods.smooth_iterations, 0.08);
    let w = smoothed.width;
    let h = smoothed.height;
    let span = (mods.white_clip - mods.black_clip).max(0.01);
    let fade = mods.edge_fade_pct.clamp(0.0, 0.45);

    let mut out = vec![0.0f32; w * h];
    out.par_chunks_mut(w).enumerate().for_each(|(y, row)| {
        let ny = if h > 1 { y as f32 / (h - 1) as f32 } else { 0.5 };
        for x in 0..w {
            let nx = if w > 1 { x as f32 / (w - 1) as f32 } else { 0.5 };
            let mut v = smoothed.data[y * w + x];
            if mods.invert {
                v = 1.0 - v;
            }
            // Black/white point clipping to clean zero-plane
            v = ((v - mods.black_clip) / span).clamp(0.0, 1.0);

            // Smooth cosine edge fade
            if fade > 1e-4 {
                let dx = nx.min(1.0 - nx);
                let dy = ny.min(1.0 - ny);
                let fx = if dx < fade {
                    0.5 - 0.5 * (std::f32::consts::PI * dx / fade).cos()
                } else {
                    1.0
                };
                let fy = if dy < fade {
                    0.5 - 0.5 * (std::f32::consts::PI * dy / fade).cos()
                } else {
                    1.0
                };
                v *= fx * fy;
            }

            // Optional dome/dish base shape
            let rx = (nx - 0.5) * 2.0;
            let ry = (ny - 0.5) * 2.0;
            let r2 = (rx * rx + ry * ry).min(1.0);
            let dome = (1.0 - r2) * mods.dome_dish_mm as f32;

            // Convert normalized height (1.0 = top surface, 0.0 = deepest floor) into Z mm (<= 0)
            let z_mm = -((1.0 - v) * mods.z_height_mm as f32) + mods.z_offset_mm as f32 + dome;
            row[x] = z_mm.min(0.0);
        }
    });

    Heightfield {
        width: w,
        height: h,
        size_x_mm: source.size_x_mm,
        size_y_mm: source.size_y_mm,
        data: out,
    }
}

/// Composite two physical heightfields of identical dimensions using CNC relief blend modes.
pub fn blend_heightfields(base: &Heightfield, overlay: &Heightfield, mode: BlendMode) -> Heightfield {
    assert_eq!(base.data.len(), overlay.data.len());
    let data: Vec<f32> = base
        .data
        .par_iter()
        .zip(overlay.data.par_iter())
        .map(|(&a, &b)| match mode {
            BlendMode::MergeHigh => a.max(b),
            BlendMode::MergeLow => a.min(b),
            BlendMode::Add => a + b,
            BlendMode::Subtract => a - b,
            BlendMode::Multiply => a * b,
        })
        .collect();

    Heightfield {
        width: base.width,
        height: base.height,
        size_x_mm: base.size_x_mm,
        size_y_mm: base.size_y_mm,
        data,
    }
}

/// Procedural high-resolution sample relief generator so users can test immediately out-of-the-box.
pub fn generate_sample_relief(preset: &str, width: usize, height: usize, size_x_mm: f64, size_y_mm: f64) -> Heightfield {
    let mut data = vec![0.0f32; width * height];
    data.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        let v = (y as f32 / (height - 1).max(1) as f32) * 2.0 - 1.0;
        for x in 0..width {
            let u = (x as f32 / (width - 1).max(1) as f32) * 2.0 - 1.0;
            let r = (u * u + v * v).sqrt();
            let theta = v.atan2(u);

            let h = match preset {
                "mountain_topo" => {
                    let peak1 = (-((u + 0.25).powi(2) + (v + 0.15).powi(2)) * 5.0).exp() * 0.9;
                    let peak2 = (-((u - 0.35).powi(2) + (v - 0.2).powi(2)) * 7.5).exp() * 0.72;
                    let ridge = (((u * 6.0 + v * 3.0).sin() * (v * 5.0 - u * 2.0).cos()) * 0.5 + 0.5) * 0.22;
                    let detail = ((u * 19.0).sin() * (v * 17.0).cos()) * 0.04;
                    (peak1 + peak2 + ridge * (1.0 - r * 0.5).max(0.0) + detail).clamp(0.0, 1.0)
                }
                "sunburst_frame" => {
                    let border: f32 = if u.abs().max(v.abs()) > 0.82 { 0.85 } else { 0.0 };
                    let rays = (((theta * 16.0).cos() * 0.5 + 0.5) * (1.0 - (r * 0.9).min(1.0))) * 0.7;
                    let center = (1.0 - (r / 0.28).powi(2)).max(0.0) * 0.95;
                    border.max(rays).max(center).clamp(0.0, 1.0)
                }
                _ => {
                    // "celtic_medallion" default
                    let ring_outer = (1.0 - ((r - 0.78) / 0.09).powi(2)).max(0.0) * 0.82;
                    let ring_inner = (1.0 - ((r - 0.42) / 0.07).powi(2)).max(0.0) * 0.78;
                    let petals = (((theta * 6.0).cos() * 0.5 + 0.5) * (1.0 - ((r - 0.58) / 0.22).powi(2)).max(0.0)) * 0.72;
                    let weave = (((theta * 12.0 + r * 14.0).sin() * 0.5 + 0.5) * ring_outer * 0.35).max(0.0);
                    let boss = (1.0 - (r / 0.24).powi(2)).max(0.0) * 0.98;
                    (ring_outer + weave).max(ring_inner).max(petals).max(boss).clamp(0.0, 1.0)
                }
            };
            row[x] = h;
        }
    });

    Heightfield {
        width,
        height,
        size_x_mm,
        size_y_mm,
        data,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_true_16bit_png_without_quantization_loss() {
        let mut buf = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut buf, 4, 2);
            encoder.set_color(png::ColorType::Grayscale);
            encoder.set_depth(png::BitDepth::Sixteen);
            let mut writer = encoder.write_header().unwrap();
            let pixels: [u16; 8] = [0, 1000, 1001, 32768, 50000, 60000, 65534, 65535];
            let bytes: Vec<u8> = pixels.iter().flat_map(|p| p.to_be_bytes()).collect();
            writer.write_image_data(&bytes).unwrap();
        }

        let hf = Heightfield::from_image_bytes(&buf, 100.0, 50.0).unwrap();
        assert_eq!(hf.width, 4);
        assert_eq!(hf.height, 2);
        // Image row 0 (top) maps to CNC row 1 (back/top), image row 1 (bottom) maps to CNC row 0 (front/bottom).
        // 1000 and 1001 would collide in 8-bit, but must remain distinct in 16-bit!
        assert!(hf.get(2, 1) > hf.get(1, 1));
        assert!((hf.get(3, 0) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn black_clip_flattens_background_to_deepest_z() {
        let sample = generate_sample_relief("celtic_medallion", 64, 64, 150.0, 150.0);
        let mods = ReliefModifiers {
            z_height_mm: 10.0,
            black_clip: 0.05,
            ..Default::default()
        };
        let z_hf = apply_relief_modifiers(&sample, &mods);
        // Corners of circular medallion are clipped to -10.0mm
        assert!((z_hf.get(0, 0) - (-10.0)).abs() < 0.05);
        // Center boss peaks near 0.0mm
        assert!(z_hf.get(32, 32) > -1.0);
    }
}
