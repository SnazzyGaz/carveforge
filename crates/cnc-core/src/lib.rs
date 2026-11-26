use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Units {
    Millimeters,
    Inches,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OriginMode {
    TopFrontLeft,
    TopCenter,
    SpoilboardBottomLeft,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stock {
    pub width_mm: f64,
    pub height_mm: f64,
    pub thickness_mm: f64,
    pub origin: OriginMode,
    pub safe_z_mm: f64,
    pub material_id: String,
}

impl Default for Stock {
    fn default() -> Self {
        Self {
            width_mm: 200.0,
            height_mm: 200.0,
            thickness_mm: 19.0,
            origin: OriginMode::TopFrontLeft,
            safe_z_mm: 10.0,
            material_id: "walnut".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClampZone {
    pub id: String,
    pub name: String,
    pub x_min_mm: f64,
    pub y_min_mm: f64,
    pub x_max_mm: f64,
    pub y_max_mm: f64,
    /// Height above the top of stock (positive mm)
    pub height_above_stock_mm: f64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ToolKind {
    FlatEndmill,
    BallNose,
    TaperedBallNose {
        tip_radius_mm: f64,
        side_angle_deg: f64,
    },
    BullNose {
        corner_radius_mm: f64,
    },
    VBit {
        included_angle_deg: f64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Tool {
    pub id: String,
    pub tool_number: u32,
    pub name: String,
    pub kind: ToolKind,
    /// Nominal shank/cutting diameter in mm
    pub diameter_mm: f64,
    pub flute_length_mm: f64,
    pub stickout_mm: f64,
    pub flutes: u8,
    pub carbide: bool,
}

impl Tool {
    /// Returns the cutter vertical height offset K(r) >= 0 at radial distance `r` from axis.
    /// Returns `None` if `r` lies outside the cutting radius.
    pub fn profile_height_at_radius(&self, r: f64) -> Option<f64> {
        let max_r = self.diameter_mm * 0.5;
        if r < 0.0 || r > max_r + 1e-6 {
            return None;
        }
        let r = r.min(max_r);
        match self.kind {
            ToolKind::FlatEndmill => Some(0.0),
            ToolKind::BallNose => {
                let h = max_r - (max_r * max_r - r * r).max(0.0).sqrt();
                Some(h)
            }
            ToolKind::TaperedBallNose {
                tip_radius_mm,
                side_angle_deg,
            } => {
                let tr = tip_radius_mm.min(max_r).max(0.05);
                let alpha = side_angle_deg.to_radians();
                // Tangency point between spherical tip and conical taper
                let r_tan = tr * alpha.cos();
                if r <= r_tan {
                    let h = tr - (tr * tr - r * r).max(0.0).sqrt();
                    Some(h)
                } else {
                    let h_tan = tr * (1.0 - alpha.sin());
                    let slope = 1.0 / alpha.tan().max(1e-4);
                    let h = h_tan + (r - r_tan) * slope;
                    if h <= self.flute_length_mm {
                        Some(h)
                    } else {
                        Some(self.flute_length_mm)
                    }
                }
            }
            ToolKind::BullNose { corner_radius_mm } => {
                let cr = corner_radius_mm.min(max_r).max(0.0);
                let flat_r = (max_r - cr).max(0.0);
                if r <= flat_r {
                    Some(0.0)
                } else {
                    let dr = r - flat_r;
                    Some(cr - (cr * cr - dr * dr).max(0.0).sqrt())
                }
            }
            ToolKind::VBit { included_angle_deg } => {
                let half = (included_angle_deg * 0.5).to_radians().max(0.05);
                Some(r / half.tan())
            }
        }
    }

    pub fn effective_tip_diameter_mm(&self) -> f64 {
        match self.kind {
            ToolKind::TaperedBallNose { tip_radius_mm, .. } => tip_radius_mm * 2.0,
            ToolKind::VBit { .. } => 0.4,
            _ => self.diameter_mm,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RigidityTier {
    DesktopLight,     // e.g. 3018 / light belt router
    HobbyBelt,        // e.g. Shapeoko / X-Carve belt
    ProsumerScrew,    // e.g. LongMill / Onefinity / PrintNC / Avid
    IndustrialVmc,    // e.g. Haas / Tormach / Cast-iron mill
}

impl RigidityTier {
    pub fn factor(self) -> f64 {
        match self {
            RigidityTier::DesktopLight => 0.35,
            RigidityTier::HobbyBelt => 0.6,
            RigidityTier::ProsumerScrew => 0.85,
            RigidityTier::IndustrialVmc => 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MachineProfile {
    pub id: String,
    pub name: String,
    pub controller: String,
    pub travel_x_mm: f64,
    pub travel_y_mm: f64,
    pub travel_z_mm: f64,
    pub max_feed_mm_min: f64,
    pub max_spindle_rpm: u32,
    pub min_spindle_rpm: u32,
    pub spindle_power_watts: f64,
    pub rigidity: RigidityTier,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaterialPreset {
    pub id: String,
    pub name: String,
    pub category: String,
    pub color_hex: String,
    /// Recommended surface speed in meters per minute (carbide)
    pub surface_speed_m_min: f64,
    /// Base chipload in mm/tooth for a 6.35mm (1/4") tool
    pub base_chipload_mm: f64,
    /// Specific cutting energy (N/mm^2)
    pub specific_energy_n_mm2: f64,
    pub max_doc_ratio: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeedRecommendation {
    pub rpm: u32,
    pub feed_mm_min: f64,
    pub plunge_mm_min: f64,
    pub stepdown_mm: f64,
    pub stepover_pct: f64,
    pub chipload_mm: f64,
    pub estimated_deflection_mm: f64,
    pub spindle_load_pct: f64,
    pub warnings: Vec<String>,
}

/// Physics-guided feeds & speeds calculation.
/// `aggressiveness` ranges from 0.0 (Gentle/Conservative) to 1.0 (Fast/Aggressive).
pub fn calculate_feeds_and_speeds(
    tool: &Tool,
    material: &MaterialPreset,
    machine: &MachineProfile,
    aggressiveness: f64,
) -> FeedRecommendation {
    let aggr = aggressiveness.clamp(0.0, 1.0);
    let aggr_scale = 0.55 + aggr * 0.70; // 0.55x to 1.25x
    let rigidity = machine.rigidity.factor();
    let carbide_mult = if tool.carbide { 1.0 } else { 0.55 };

    let eff_d = tool.diameter_mm.max(0.5);
    let ideal_rpm = (material.surface_speed_m_min * 1000.0 * carbide_mult)
        / (std::f64::consts::PI * eff_d);
    let rpm = (ideal_rpm as u32)
        .clamp(machine.min_spindle_rpm.max(1000), machine.max_spindle_rpm);

    // Scale chipload proportionally with tool diameter, with radial chip-thinning boost for light-stepover ball/tapered relief bits
    let tip_d = tool.effective_tip_diameter_mm();
    let d_scale = (tip_d / 6.35).clamp(0.28, 1.5);
    let chip_thinning_boost = match tool.kind {
        ToolKind::TaperedBallNose { .. } | ToolKind::BallNose => 2.6,
        _ => 1.0,
    };
    let target_chipload = material.base_chipload_mm * d_scale * rigidity * aggr_scale * chip_thinning_boost;

    let raw_feed = (rpm as f64) * (tool.flutes.max(1) as f64) * target_chipload;
    let feed_mm_min = raw_feed.clamp(120.0, machine.max_feed_mm_min);
    let actual_chipload = feed_mm_min / ((rpm as f64) * (tool.flutes.max(1) as f64));
    let plunge_mm_min = (feed_mm_min * 0.35).clamp(60.0, machine.max_feed_mm_min * 0.4);

    let stepdown_mm = (tool.diameter_mm * material.max_doc_ratio * rigidity * aggr_scale)
        .clamp(0.3, tool.flute_length_mm * 0.85);

    let stepover_pct = match tool.kind {
        ToolKind::TaperedBallNose { .. } | ToolKind::BallNose => (8.0 + aggr * 6.0).round(),
        ToolKind::VBit { .. } => (10.0 + aggr * 8.0).round(),
        _ => (35.0 + aggr * 20.0).round(),
    };

    // Material removal rate (cm^3/min) and power estimate
    let woc_mm = tool.diameter_mm * (stepover_pct / 100.0);
    let mrr_mm3_sec = (stepdown_mm * woc_mm * feed_mm_min) / 60.0;
    let power_watts = (mrr_mm3_sec * material.specific_energy_n_mm2) / 1000.0;
    let spindle_load_pct = ((power_watts / machine.spindle_power_watts.max(100.0)) * 100.0).min(200.0);

    // Cantilever beam deflection approximation: delta = F * L^3 / (3 * E * I)
    let cutting_force_n = (power_watts / ((std::f64::consts::PI * eff_d * rpm as f64 / 60000.0).max(0.1)))
        .clamp(0.5, 500.0);
    let e_gpa = if tool.carbide { 600_000.0 } else { 210_000.0 }; // N/mm^2
    let i_mm4 = std::f64::consts::PI * eff_d.powi(4) / 64.0;
    let l_mm = tool.stickout_mm.max(tool.flute_length_mm);
    let deflection_mm = (cutting_force_n * l_mm.powi(3)) / (3.0 * e_gpa * i_mm4.max(1e-6));

    let mut warnings = Vec::new();
    if deflection_mm > 0.05 {
        warnings.push(format!(
            "High tool deflection ({:.3} mm) — reduce stickout or lower aggressiveness.",
            deflection_mm
        ));
    }
    if spindle_load_pct > 80.0 {
        warnings.push(format!(
            "High spindle load ({:.0}%) — reduce stepdown or feedrate.",
            spindle_load_pct
        ));
    }
    if actual_chipload < 0.008 {
        warnings.push("Very low chipload — risk of wood burning/rubbing; lower RPM or increase feed.".to_string());
    }

    FeedRecommendation {
        rpm,
        feed_mm_min: (feed_mm_min * 10.0).round() / 10.0,
        plunge_mm_min: (plunge_mm_min * 10.0).round() / 10.0,
        stepdown_mm: (stepdown_mm * 100.0).round() / 100.0,
        stepover_pct,
        chipload_mm: (actual_chipload * 10000.0).round() / 10000.0,
        estimated_deflection_mm: (deflection_mm * 10000.0).round() / 10000.0,
        spindle_load_pct: (spindle_load_pct * 10.0).round() / 10.0,
        warnings,
    }
}

pub fn default_tools() -> Vec<Tool> {
    vec![
        Tool {
            id: "flat-6.35".into(),
            tool_number: 1,
            name: "1/4\" (6.35mm) Flat Endmill — 2-Flute Upcut".into(),
            kind: ToolKind::FlatEndmill,
            diameter_mm: 6.35,
            flute_length_mm: 22.0,
            stickout_mm: 28.0,
            flutes: 2,
            carbide: true,
        },
        Tool {
            id: "flat-3.175".into(),
            tool_number: 2,
            name: "1/8\" (3.175mm) Flat Endmill — 2-Flute".into(),
            kind: ToolKind::FlatEndmill,
            diameter_mm: 3.175,
            flute_length_mm: 14.0,
            stickout_mm: 20.0,
            flutes: 2,
            carbide: true,
        },
        Tool {
            id: "ball-6.35".into(),
            tool_number: 3,
            name: "1/4\" (6.35mm) Ball Nose — 2-Flute".into(),
            kind: ToolKind::BallNose,
            diameter_mm: 6.35,
            flute_length_mm: 22.0,
            stickout_mm: 28.0,
            flutes: 2,
            carbide: true,
        },
        Tool {
            id: "tbn-r0.5".into(),
            tool_number: 4,
            name: "R0.5mm Tapered Ball Nose (5.2° — Relief Master)".into(),
            kind: ToolKind::TaperedBallNose {
                tip_radius_mm: 0.5,
                side_angle_deg: 5.2,
            },
            diameter_mm: 6.35,
            flute_length_mm: 30.0,
            stickout_mm: 34.0,
            flutes: 2,
            carbide: true,
        },
        Tool {
            id: "tbn-r0.25".into(),
            tool_number: 5,
            name: "R0.25mm Micro Tapered Ball Nose (6.2° — Fine Detail)".into(),
            kind: ToolKind::TaperedBallNose {
                tip_radius_mm: 0.25,
                side_angle_deg: 6.2,
            },
            diameter_mm: 3.175,
            flute_length_mm: 15.0,
            stickout_mm: 22.0,
            flutes: 2,
            carbide: true,
        },
        Tool {
            id: "vbit-60".into(),
            tool_number: 6,
            name: "60° V-Bit (12.7mm) — V-Carve & Chamfer".into(),
            kind: ToolKind::VBit {
                included_angle_deg: 60.0,
            },
            diameter_mm: 12.7,
            flute_length_mm: 11.0,
            stickout_mm: 20.0,
            flutes: 2,
            carbide: true,
        },
    ]
}

pub fn default_materials() -> Vec<MaterialPreset> {
    vec![
        MaterialPreset {
            id: "walnut".into(),
            name: "Black Walnut (Hardwood)".into(),
            category: "Wood".into(),
            color_hex: "#5C3A21".into(),
            surface_speed_m_min: 320.0,
            base_chipload_mm: 0.08,
            specific_energy_n_mm2: 55.0,
            max_doc_ratio: 0.5,
        },
        MaterialPreset {
            id: "maple".into(),
            name: "Hard Maple (Hardwood)".into(),
            category: "Wood".into(),
            color_hex: "#D8B68A".into(),
            surface_speed_m_min: 300.0,
            base_chipload_mm: 0.075,
            specific_energy_n_mm2: 65.0,
            max_doc_ratio: 0.45,
        },
        MaterialPreset {
            id: "cherry".into(),
            name: "American Cherry".into(),
            category: "Wood".into(),
            color_hex: "#9B4E32".into(),
            surface_speed_m_min: 340.0,
            base_chipload_mm: 0.085,
            specific_energy_n_mm2: 50.0,
            max_doc_ratio: 0.55,
        },
        MaterialPreset {
            id: "mdf".into(),
            name: "MDF / Engineered Board".into(),
            category: "Wood".into(),
            color_hex: "#B8976F".into(),
            surface_speed_m_min: 380.0,
            base_chipload_mm: 0.11,
            specific_energy_n_mm2: 35.0,
            max_doc_ratio: 0.75,
        },
        MaterialPreset {
            id: "acrylic".into(),
            name: "Cast Acrylic (PMMA)".into(),
            category: "Plastic".into(),
            color_hex: "#7AC7E8".into(),
            surface_speed_m_min: 220.0,
            base_chipload_mm: 0.06,
            specific_energy_n_mm2: 85.0,
            max_doc_ratio: 0.35,
        },
        MaterialPreset {
            id: "aluminum-6061".into(),
            name: "6061-T6 Aluminum".into(),
            category: "Metal".into(),
            color_hex: "#B5BDC4".into(),
            surface_speed_m_min: 180.0,
            base_chipload_mm: 0.035,
            specific_energy_n_mm2: 750.0,
            max_doc_ratio: 0.2,
        },
        MaterialPreset {
            id: "brass-360".into(),
            name: "360 Free-Machining Brass".into(),
            category: "Metal".into(),
            color_hex: "#D4AF37".into(),
            surface_speed_m_min: 150.0,
            base_chipload_mm: 0.03,
            specific_energy_n_mm2: 900.0,
            max_doc_ratio: 0.18,
        },
    ]
}

pub fn default_machines() -> Vec<MachineProfile> {
    vec![
        MachineProfile {
            id: "desktop-3018".into(),
            name: "Desktop 3018 / Compact Router (GRBL)".into(),
            controller: "grbl".into(),
            travel_x_mm: 300.0,
            travel_y_mm: 180.0,
            travel_z_mm: 45.0,
            max_feed_mm_min: 1200.0,
            max_spindle_rpm: 12000,
            min_spindle_rpm: 3000,
            spindle_power_watts: 300.0,
            rigidity: RigidityTier::DesktopLight,
        },
        MachineProfile {
            id: "hobby-belt-600".into(),
            name: "Hobby Belt Router (Shapeoko / X-Carve Class)".into(),
            controller: "grbl".into(),
            travel_x_mm: 600.0,
            travel_y_mm: 600.0,
            travel_z_mm: 95.0,
            max_feed_mm_min: 4500.0,
            max_spindle_rpm: 24000,
            min_spindle_rpm: 10000,
            spindle_power_watts: 900.0,
            rigidity: RigidityTier::HobbyBelt,
        },
        MachineProfile {
            id: "prosumer-screw-1200".into(),
            name: "Prosumer Ballscrew Router (LongMill / Onefinity / PrintNC)".into(),
            controller: "grblhal".into(),
            travel_x_mm: 1220.0,
            travel_y_mm: 1220.0,
            travel_z_mm: 150.0,
            max_feed_mm_min: 7500.0,
            max_spindle_rpm: 24000,
            min_spindle_rpm: 6000,
            spindle_power_watts: 2200.0,
            rigidity: RigidityTier::ProsumerScrew,
        },
        MachineProfile {
            id: "pro-vmc".into(),
            name: "Industrial 3-Axis VMC (Haas / LinuxCNC / Centroid)".into(),
            controller: "haas_fanuc".into(),
            travel_x_mm: 762.0,
            travel_y_mm: 406.0,
            travel_z_mm: 508.0,
            max_feed_mm_min: 15000.0,
            max_spindle_rpm: 12000,
            min_spindle_rpm: 500,
            spindle_power_watts: 15000.0,
            rigidity: RigidityTier::IndustrialVmc,
        },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tapered_ball_nose_profile_is_monotonic_and_continuous() {
        let tool = &default_tools()[3]; // R0.5mm Tapered Ball Nose
        let mut prev = -1.0;
        for i in 0..=60 {
            let r = (i as f64 / 60.0) * (tool.diameter_mm * 0.5);
            let h = tool.profile_height_at_radius(r).expect("valid radius");
            assert!(h >= prev - 1e-9, "height must increase monotonically with radius");
            prev = h;
        }
        assert!(tool.profile_height_at_radius(tool.diameter_mm).is_none());
    }

    #[test]
    fn feeds_and_speeds_scale_with_rigidity() {
        let tool = &default_tools()[0];
        let mat = &default_materials()[0];
        let light = &default_machines()[0];
        let pro = &default_machines()[2];
        let f_light = calculate_feeds_and_speeds(tool, mat, light, 0.5);
        let f_pro = calculate_feeds_and_speeds(tool, mat, pro, 0.5);
        assert!(f_pro.feed_mm_min > f_light.feed_mm_min);
        assert!(f_pro.stepdown_mm > f_light.stepdown_mm);
    }
}
