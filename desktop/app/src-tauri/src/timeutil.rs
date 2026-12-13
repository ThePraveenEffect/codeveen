// Time helpers without a chrono dependency: civil-from-days math
// (Howard Hinnant's algorithm), covered by unit tests.

pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y, m, d)
}

pub fn stamp_from_secs(secs: u64) -> (String, String) {
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    let (h, mi, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, m, d) = civil_from_days(days);
    (
        format!("{y:04}{m:02}{d:02}{h:02}{mi:02}{s:02}"),
        format!("{y:04}-{m:02}-{d:02}T{h:02}:{mi:02}:{s:02}+00:00"),
    )
}

/// (YYYYMMDDHHMMSS, RFC3339-ish UTC) for now.
pub fn now_stamp() -> (String, String) {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    stamp_from_secs(secs)
}

pub fn new_id() -> String {
    let (stamp, _) = now_stamp();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let hex = format!("{:08x}", (nanos ^ (nanos >> 32)) as u32);
    format!("{stamp}-{hex}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn epoch_zero_is_1970_01_01() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(
            stamp_from_secs(0),
            ("19700101000000".into(), "1970-01-01T00:00:00+00:00".into())
        );
    }

    #[test]
    fn known_date_2026_12_08() {
        // 2026-12-08 17:20:44 UTC == 1796750444
        let (stamp, rfc) = stamp_from_secs(1796750444);
        assert_eq!(stamp, "20261208172044");
        assert_eq!(rfc, "2026-12-08T17:20:44+00:00");
    }

    #[test]
    fn leap_day_2024_02_29() {
        // 2024-02-29 00:00:00 UTC == 1709164800
        assert_eq!(civil_from_days(1709164800 / 86400), (2024, 2, 29));
    }
}
