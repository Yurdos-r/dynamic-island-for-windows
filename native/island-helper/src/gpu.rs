//! `gpu` topic: total GPU engine utilization through PDH, with the same
//! semantics as `Get-GpuPercent` in `src/main/native-system-helper.ps1` (sum
//! every `engtype_` instance, round, clamp to 0..=100). The English counter
//! path makes it locale-independent.

use windows::core::{w, PCWSTR};
use windows::Win32::System::Performance::{
    PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW,
    PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY,
};

use crate::protocol::dotnet_round;

const PDH_MORE_DATA: u32 = 0x8000_07D2;
const PDH_CSTATUS_VALID_DATA: u32 = 0;
const PDH_CSTATUS_NEW_DATA: u32 = 1;

/// Sums the instances whose name contains `engtype_` (PowerShell `-match` is
/// case-insensitive), then `[Math]::Min(100, [Math]::Max(0, [Math]::Round(sum)))`.
pub fn sum_engines<'a, I>(samples: I) -> u32
where
    I: IntoIterator<Item = (&'a str, f64)>,
{
    let sum: f64 = samples
        .into_iter()
        .filter(|(name, value)| name.to_ascii_lowercase().contains("engtype_") && value.is_finite())
        .map(|(_, value)| value)
        .sum();
    dotnet_round(sum).clamp(0.0, 100.0) as u32
}

pub struct GpuQuery {
    query: PDH_HQUERY,
    counter: PDH_HCOUNTER,
    pub last_error: Option<String>,
}

impl GpuQuery {
    /// Opens the query and takes the priming sample (rate counters need two).
    pub fn open() -> Result<GpuQuery, String> {
        let mut query = PDH_HQUERY::default();
        let status = unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut query) };
        if status != 0 {
            return Err(format!("PdhOpenQueryW failed: 0x{status:08X}"));
        }
        let mut counter = PDH_HCOUNTER::default();
        let status =
            unsafe { PdhAddEnglishCounterW(query, w!("\\GPU Engine(*)\\Utilization Percentage"), 0, &mut counter) };
        if status != 0 {
            unsafe {
                PdhCloseQuery(query);
            }
            return Err(format!("PdhAddEnglishCounterW failed: 0x{status:08X}"));
        }
        unsafe {
            PdhCollectQueryData(query);
        }
        Ok(GpuQuery { query, counter, last_error: None })
    }

    pub fn sample(&self) -> Result<u32, String> {
        let samples = self.sample_instances()?;
        Ok(sum_engines(samples.iter().map(|(n, v)| (n.as_str(), *v))))
    }

    /// One collection: every instance name with its formatted value.
    pub fn sample_instances(&self) -> Result<Vec<(String, f64)>, String> {
        let status = unsafe { PdhCollectQueryData(self.query) };
        if status != 0 {
            return Err(format!("PdhCollectQueryData failed: 0x{status:08X}"));
        }

        // Instances come and go with processes, so size the buffer each time
        // and retry if it grew between the two calls.
        for _ in 0..4 {
            let mut bytes = 0u32;
            let mut count = 0u32;
            let status =
                unsafe { PdhGetFormattedCounterArrayW(self.counter, PDH_FMT_DOUBLE, &mut bytes, &mut count, None) };
            if status != PDH_MORE_DATA {
                if status == 0 {
                    return Ok(Vec::new());
                }
                return Err(format!("PdhGetFormattedCounterArrayW failed: 0x{status:08X}"));
            }

            let words = (bytes as usize).div_ceil(8).max(1);
            let mut buf = vec![0u64; words];
            let items_ptr = buf.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
            let status = unsafe {
                PdhGetFormattedCounterArrayW(self.counter, PDH_FMT_DOUBLE, &mut bytes, &mut count, Some(items_ptr))
            };
            if status == PDH_MORE_DATA {
                continue;
            }
            if status != 0 {
                return Err(format!("PdhGetFormattedCounterArrayW failed: 0x{status:08X}"));
            }

            let items = unsafe { std::slice::from_raw_parts(items_ptr, count as usize) };
            return Ok(items
                .iter()
                .filter(|item| {
                    let c = item.FmtValue.CStatus;
                    c == PDH_CSTATUS_VALID_DATA || c == PDH_CSTATUS_NEW_DATA
                })
                .map(|item| {
                    let name = unsafe { item.szName.to_string() }.unwrap_or_default();
                    let value = unsafe { item.FmtValue.Anonymous.doubleValue };
                    (name, value)
                })
                .collect());
        }
        Err("PdhGetFormattedCounterArrayW kept growing".to_string())
    }
}

impl Drop for GpuQuery {
    fn drop(&mut self) {
        unsafe {
            PdhCloseQuery(self.query);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sums_only_engine_type_instances() {
        let samples = [
            ("pid_1234_luid_0x00000000_0x0000D1F0_phys_0_eng_0_engtype_3D", 12.4),
            ("pid_1234_luid_0x00000000_0x0000D1F0_phys_0_eng_1_engtype_VideoDecode", 3.3),
            ("pid_99_luid_0x00000000_0x0000D1F0_phys_0_eng_0_ENGTYPE_Copy", 1.0),
            ("_Total", 80.0),
            ("something_else", 50.0),
        ];
        assert_eq!(sum_engines(samples.iter().copied()), 17);
    }

    #[test]
    fn clamps_and_rounds_like_dotnet() {
        assert_eq!(sum_engines([("engtype_3D", 60.0), ("engtype_3D", 70.0)]), 100);
        assert_eq!(sum_engines([("engtype_3D", -5.0)]), 0);
        assert_eq!(sum_engines([("engtype_3D", 2.5)]), 2); // banker's rounding
        assert_eq!(sum_engines([("engtype_3D", 3.5)]), 4);
        assert_eq!(sum_engines(std::iter::empty()), 0);
        assert_eq!(sum_engines([("engtype_3D", f64::NAN), ("engtype_3D", 7.0)]), 7);
    }

    /// Live check against this machine's PDH (run with `--ignored --nocapture`).
    #[test]
    #[ignore]
    fn live_pdh_sees_engine_instances() {
        let query = GpuQuery::open().expect("open PDH query");
        std::thread::sleep(std::time::Duration::from_millis(500));
        let samples = query.sample_instances().expect("sample");
        let engines = samples.iter().filter(|(n, _)| n.to_ascii_lowercase().contains("engtype_")).count();
        let busiest = samples.iter().cloned().fold(("".to_string(), 0.0), |a, b| if b.1 > a.1 { b } else { a });
        println!(
            "instances={} engtype={} busiest={:?} sum={}",
            samples.len(),
            engines,
            busiest,
            query.sample().unwrap()
        );
        assert!(engines > 0, "expected GPU engine instances");
    }
}
