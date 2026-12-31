//! Volatile reference advancement policy. The sequencer owns admission and persistence.

use std::collections::VecDeque;

use sea_core::EventPosition;

/// The only policy selection point. No dispatch or policy parameter on session types.
pub(super) type ActivePolicy = CooperativeWindow;

/// Proposes a minimum reference for the next eligible event.
///
/// `recent` contains committed positions in order, oldest first. It can be empty after
/// recovery. Positions are opaque: choose an observed position, never synthesize one.
/// `members` gives the last declared reference of each live session, substituting the
/// candidate reference for its author on application submissions. A missing reference
/// precedes all positions. Departing members have already been removed. The carrying
/// reference is included even when no members remain.
///
/// Proposals are speculative: they may never commit. They must not mutate progress,
/// block or perform I/O. Only the last candidate in a batch can propose an advance.
/// The sequencer bounds the proposal by the carrying reference and the committed floor,
/// and restores the persisted result without replaying past policy decisions.
pub(super) trait ReferenceFloorPolicy {
    /// Number of recent committed positions needed by this policy.
    const HISTORY: usize;

    /// Returns `None` to propose no advance.
    fn propose(
        floor: Option<EventPosition>,
        recent: &VecDeque<EventPosition>,
        members: impl Iterator<Item = Option<EventPosition>>,
    ) -> Option<EventPosition>;
}

/// Follow the slowest member, but do not let inactive sessions pin history indefinitely.
pub(super) struct CooperativeWindow;

/// Number of recent positions from the lag candidate through the head.
const REFERENCE_LAG: usize = 1024;
/// Minimum number of committed entries per window-driven floor advance.
const FLOOR_STEP: usize = 64;

impl ReferenceFloorPolicy for CooperativeWindow {
    const HISTORY: usize = REFERENCE_LAG + FLOOR_STEP - 1;

    fn propose(
        floor: Option<EventPosition>,
        recent: &VecDeque<EventPosition>,
        mut members: impl Iterator<Item = Option<EventPosition>>,
    ) -> Option<EventPosition> {
        // Count actual entries, not the numeric distance between opaque positions.
        let window = recent.len().checked_sub(Self::HISTORY).and_then(|start| {
            (Some(recent[start]) > floor).then(|| recent[start + FLOOR_STEP - 1])
        });
        // A single observer at or behind the floor rules out a cooperative advance.
        let mut cooperative = members.next().flatten();
        if cooperative <= floor {
            return window;
        }
        for member in members {
            if member <= floor {
                return window;
            }
            cooperative = cooperative.min(member);
        }
        cooperative.max(window)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_member_stops_the_scan_without_blocking_the_window() {
        let recent: VecDeque<_> = (1..=1200).map(EventPosition::new).collect();
        let floor = Some(EventPosition::new(64));
        let members = [recent.back().copied(), floor]
            .into_iter()
            .chain(std::iter::from_fn(|| {
                panic!("scanned beyond a pinned member")
            }));
        assert_eq!(
            CooperativeWindow::propose(floor, &recent, members),
            Some(EventPosition::new(177))
        );
    }

    #[test]
    fn cooperative_progress_is_not_debounced() {
        let recent = VecDeque::from([EventPosition::new(10), EventPosition::new(90)]);
        let propose = |member| {
            CooperativeWindow::propose(None, &recent, [member, recent.back().copied()].into_iter())
        };
        assert_eq!(propose(None), None);
        assert_eq!(propose(recent.front().copied()), recent.front().copied());
        assert_eq!(propose(recent.back().copied()), recent.back().copied());
    }

    #[test]
    fn floor_debounce_counts_events_not_numeric_position_units() {
        let mut recent = VecDeque::new();
        let mut floor = None;
        let position = |n: u64| EventPosition::new(8 + n * n * 4099);
        for ordinal in 1..=1152_u64 {
            recent.push_back(position(ordinal));
            floor = floor.max(CooperativeWindow::propose(
                floor,
                &recent,
                [None].into_iter(),
            ));
            let expected = ordinal.saturating_sub(1023) / 64 * 64;
            assert_eq!(floor, (expected != 0).then(|| position(expected)));
        }
    }
}
