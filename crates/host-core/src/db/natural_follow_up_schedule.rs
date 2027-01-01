//! Host-local calendar scheduling. Persist resolved dates/instants; never reparse on restart.
use chrono::{DateTime, Days, Local, NaiveDate, Offset, TimeZone, Timelike};

#[derive(Clone, Debug)]
pub(crate) struct Schedule {
    pub target_date: String,
    pub time_zone: String,
    pub due_at: i64,
    pub expires_at: i64,
}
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
pub(crate) fn resolve(created: i64, days: u64, receipt_zone: Option<&str>) -> Option<Schedule> {
    let zone = local_zone()?;
    if receipt_zone != Some(zone.as_str()) {
        return None;
    }
    resolve_in(&Local, created, days, zone)
}
fn resolve_in<T: TimeZone>(tz: &T, created: i64, days: u64, zone: String) -> Option<Schedule> {
    let source = DateTime::from_timestamp_millis(created)?.with_timezone(tz);
    let target = source.date_naive().checked_add_days(Days::new(days))?;
    let (due, expires) = if days == 0 {
        (
            created.checked_add(1_800_000)?,
            created.checked_add(7_200_000)?,
        )
    } else {
        (instant(tz, target, 18)?, instant(tz, target, 21)?)
    };
    (due < expires).then(|| Schedule {
        target_date: target.to_string(),
        time_zone: zone,
        due_at: due,
        expires_at: expires,
    })
}
pub(crate) fn eligible(item: &super::Item, now: i64) -> bool {
    let Some(current) = DateTime::from_timestamp_millis(now).map(|t| t.with_timezone(&Local))
    else {
        return false;
    };
    let zone = local_zone();
    let same_zone = item
        .time_zone
        .as_deref()
        .is_none_or(|s| Some(s) == zone.as_deref());
    let date = item
        .target_date
        .clone()
        .or_else(|| local_date(item.created_at));
    same_zone
        && date.as_deref() == Some(current.date_naive().to_string().as_str())
        && now >= item.due_at
        && now < item.window_ends_at
        && (8..22).contains(&current.hour())
}
/// Presentation only: never replace the stored fingerprint used for eligibility/evidence.
pub(crate) fn display_zone(item: &super::Item) -> Option<String> {
    let stored = item.time_zone.as_ref()?;
    if local_zone().as_deref() == Some(stored.as_str()) {
        if let Some(offset) = offset_at(&Local, item.due_at) {
            return Some(offset);
        }
    }
    // An unknown/changed zone stays explicit; consumers may safely fall back to UTC.
    Some(stored.clone())
}
fn offset_at<T: TimeZone>(tz: &T, at: i64) -> Option<String> {
    let offset = DateTime::from_timestamp_millis(at)?
        .with_timezone(tz)
        .offset()
        .fix();
    // Intl offset identifiers have minute precision. Never truncate historical seconds.
    (offset.local_minus_utc() % 60 == 0).then(|| offset.to_string())
}

pub(crate) fn next_check(item: &super::Item, now: i64, rate: &super::RateLimit) -> Option<i64> {
    if now >= item.window_ends_at
        || item
            .time_zone
            .as_deref()
            .is_some_and(|z| Some(z) != local_zone().as_deref())
    {
        return None;
    }
    let mut next = item.due_at.max(now.saturating_add(60_000));
    if let Some(budget) = rate.next_allowed_at {
        next = next.max(budget);
    } else if rate.delivered_today > 0 {
        return None;
    }
    let local = DateTime::from_timestamp_millis(next)?.with_timezone(&Local);
    if local.hour() < 8 {
        next = instant(&Local, local.date_naive(), 8)?;
    }
    let date = item
        .target_date
        .clone()
        .or_else(|| local_date(item.created_at))?;
    (next < item.window_ends_at
        && local_date(next).as_deref() == Some(date.as_str())
        && DateTime::from_timestamp_millis(next)?
            .with_timezone(&Local)
            .hour()
            < 22)
        .then_some(next)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{FixedOffset, LocalResult, NaiveDateTime};
    #[derive(Clone)]
    struct Seasonal;
    impl Seasonal {
        fn offset(month: u32) -> FixedOffset {
            FixedOffset::east_opt(if (4..=9).contains(&month) { 3600 } else { 0 }).unwrap()
        }
    }
    impl TimeZone for Seasonal {
        type Offset = FixedOffset;
        fn from_offset(_: &Self::Offset) -> Self {
            Self
        }
        fn offset_from_local_date(&self, d: &NaiveDate) -> LocalResult<Self::Offset> {
            use chrono::Datelike;
            LocalResult::Single(Self::offset(d.month()))
        }
        fn offset_from_local_datetime(&self, d: &NaiveDateTime) -> LocalResult<Self::Offset> {
            self.offset_from_local_date(&d.date())
        }
        fn offset_from_utc_date(&self, d: &NaiveDate) -> Self::Offset {
            use chrono::Datelike;
            Self::offset(d.month())
        }
        fn offset_from_utc_datetime(&self, d: &NaiveDateTime) -> Self::Offset {
            self.offset_from_utc_date(&d.date())
        }
    }
    #[test]
    fn natural_follow_up_display_offset_uses_due_date_not_current_season() {
        let at = |month| {
            chrono::Utc
                .with_ymd_and_hms(2027, month, 1, 18, 0, 0)
                .single()
                .unwrap()
                .timestamp_millis()
        };
        assert_eq!(offset_at(&Seasonal, at(1)).as_deref(), Some("+00:00"));
        assert_eq!(offset_at(&Seasonal, at(7)).as_deref(), Some("+01:00"));
    }
    #[derive(Clone)]
    struct GapFold;
    impl TimeZone for GapFold {
        type Offset = FixedOffset;
        fn from_offset(_: &Self::Offset) -> Self {
            Self
        }
        fn offset_from_local_date(&self, _: &NaiveDate) -> LocalResult<Self::Offset> {
            LocalResult::Single(FixedOffset::east_opt(0).unwrap())
        }
        fn offset_from_local_datetime(&self, d: &NaiveDateTime) -> LocalResult<Self::Offset> {
            let a = FixedOffset::east_opt(0).unwrap();
            let b = FixedOffset::east_opt(3600).unwrap();
            match d.hour() {
                18 => LocalResult::None,
                21 => LocalResult::Ambiguous(a, b),
                _ => LocalResult::Single(a),
            }
        }
        fn offset_from_utc_date(&self, _: &NaiveDate) -> Self::Offset {
            FixedOffset::east_opt(0).unwrap()
        }
        fn offset_from_utc_datetime(&self, _: &NaiveDateTime) -> Self::Offset {
            FixedOffset::east_opt(0).unwrap()
        }
    }
    #[test]
    fn natural_follow_up_calendar_boundary_and_dst_fail_closed() {
        let utc = FixedOffset::east_opt(0).unwrap();
        let source = utc
            .with_ymd_and_hms(2026, 12, 31, 23, 59, 0)
            .single()
            .unwrap()
            .timestamp_millis();
        let s = resolve_in(&utc, source, 1, "test".into()).unwrap();
        assert_eq!(s.target_date, "2027-01-01");
        assert_eq!(
            s.due_at,
            utc.with_ymd_and_hms(2027, 1, 1, 18, 0, 0)
                .single()
                .unwrap()
                .timestamp_millis()
        );
        assert!(resolve_in(&GapFold, source, 1, "test".into()).is_none());
        assert!(instant(&GapFold, NaiveDate::from_ymd_opt(2027, 1, 1).unwrap(), 21).is_none());
        assert!(resolve(source, 1, Some("changed-zone")).is_none());
        assert!(resolve(source, 1, None).is_none());
    }
}
