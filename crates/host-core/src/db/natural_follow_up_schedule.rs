//! Local date and zone helpers retained for receipt attestation and durable delivery budgets.
use chrono::{DateTime, Local, NaiveDate, TimeZone};

// Stable OS zone identity (not today's UTC offset: DST must not look like travel).
#[cfg(windows)]
pub(crate) fn local_zone() -> Option<String> {
    use windows_sys::Win32::System::Time::{
        GetDynamicTimeZoneInformation, DYNAMIC_TIME_ZONE_INFORMATION,
    };
    // SAFETY: the OS writes the correctly sized, initialized output structure.
    let mut info: DYNAMIC_TIME_ZONE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetDynamicTimeZoneInformation(&mut info) } == u32::MAX {
        return None;
    }
    let end = info
        .TimeZoneKeyName
        .iter()
        .position(|c| *c == 0)
        .unwrap_or(info.TimeZoneKeyName.len());
    let key = String::from_utf16(&info.TimeZoneKeyName[..end]).ok()?;
    (!key.is_empty()).then(|| {
        format!(
            "Windows:{key};dynamicDaylightDisabled={}",
            info.DynamicDaylightTimeDisabled
        )
    })
}
#[cfg(unix)]
pub(crate) fn local_zone() -> Option<String> {
    use sha2::{Digest, Sha256};
    if let Ok(tz) = std::env::var("TZ") {
        if !tz.is_empty() {
            return Some(format!("TZ:{tz}"));
        }
    }
    let bytes = std::fs::read("/etc/localtime").ok()?;
    let name = std::fs::read_link("/etc/localtime")
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned));
    Some(format!(
        "{};sha256={}",
        name.unwrap_or_else(|| "/etc/localtime".into()),
        hex::encode(Sha256::digest(bytes))
    ))
}
pub(crate) fn local_date(ms: i64) -> Option<String> {
    Some(
        DateTime::from_timestamp_millis(ms)?
            .with_timezone(&Local)
            .date_naive()
            .to_string(),
    )
}
fn instant<T: TimeZone>(tz: &T, date: NaiveDate, hour: u32) -> Option<i64> {
    // Gaps and folds are rejected, never guessed or shifted into another day.
    Some(
        tz.from_local_datetime(&date.and_hms_opt(hour, 0, 0)?)
            .single()?
            .timestamp_millis(),
    )
}
pub(crate) fn next_day_start(now: i64) -> Option<i64> {
    let date = DateTime::from_timestamp_millis(now)?
        .with_timezone(&Local)
        .date_naive()
        .succ_opt()?;
    (0..24).find_map(|h| instant(&Local, date, h))
}
