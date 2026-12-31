//! Pixel geometry shared by window placement, the drag preview and the final drop.
//! Saved positions use logical work-area coordinates. Card size and grid spacing
//! also follow the Windows text-size factor applied to WebView2.

pub struct Screen {
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub scale: f64,
    pub text_size: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Layout {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Layout {
    fn intersection(self, other: Self) -> i64 {
        let width = (self.x + self.width).min(other.x + other.width) - self.x.max(other.x);
        let height = (self.y + self.height).min(other.y + other.height) - self.y.max(other.y);
        i64::from(width.max(0)) * i64::from(height.max(0))
    }

    fn distance(self, other: Self) -> i64 {
        (i64::from(self.x) - i64::from(other.x)).pow(2)
            + (i64::from(self.y) - i64::from(other.y)).pow(2)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    Locked,
    Moving,
    Existing,
    Disconnected,
    New,
}

pub struct Placement {
    pub screen: usize,
    pub layout: Layout,
    pub priority: Priority,
}

impl Screen {
    pub fn layout(&self, size: (f64, f64), at: (f64, f64)) -> Layout {
        let content_scale = self.scale * self.text_size;
        let width = ((size.0 * content_scale).round() as i32).clamp(1, self.width);
        let height = ((size.1 * content_scale).round() as i32).clamp(1, self.height);
        let x = ((at.0 * self.scale).round() as i32).clamp(0, self.width - width);
        let y = ((at.1 * self.scale).round() as i32).clamp(0, self.height - height);
        Layout {
            x: self.x.saturating_add(x),
            y: self.y.saturating_add(y),
            width,
            height,
        }
    }

    pub fn relative(&self, x: i32, y: i32) -> (f64, f64) {
        (
            (f64::from(x) - f64::from(self.x)) / self.scale,
            (f64::from(y) - f64::from(self.y)) / self.scale,
        )
    }

    pub fn overlap(&self, rect: Layout) -> i64 {
        rect.intersection(Layout {
            x: self.x,
            y: self.y,
            width: self.width,
            height: self.height,
        })
    }

    fn gap(&self) -> i32 {
        (16.0 * self.scale * self.text_size).round() as i32
    }

    fn pitch(&self) -> i32 {
        (176.0 * self.scale * self.text_size).round().max(1.0) as i32
    }

    /// The same grid on every screen, with extra magnets at the work area's
    /// far edges and at peers placed before grid snapping was enabled.
    pub fn snap(&self, rect: Layout, peers: impl Iterator<Item = Layout>) -> Layout {
        let gap = self.gap();
        let step = self.pitch();
        let grid = |value: i32, start: i32, room: i32| {
            let n = (value - start - gap + step / 2).max(0) / step;
            let point = gap + n * step;
            let edge = (room - gap).max(0);
            let point =
                if point > room || edge.abs_diff(value - start) < point.abs_diff(value - start) {
                    edge
                } else {
                    point
                };
            start + point
        };
        let mut x = grid(rect.x, self.x, self.width - rect.width);
        let mut y = grid(rect.y, self.y, self.height - rect.height);
        for peer in peers {
            for candidate in [
                peer.x,
                peer.x + peer.width - rect.width,
                peer.x - gap - rect.width,
                peer.x + peer.width + gap,
            ] {
                if candidate >= self.x
                    && candidate + rect.width <= self.x + self.width
                    && candidate.abs_diff(rect.x) < x.abs_diff(rect.x)
                    && candidate.abs_diff(rect.x) <= gap as u32
                {
                    x = candidate;
                }
            }
            for candidate in [
                peer.y,
                peer.y + peer.height - rect.height,
                peer.y - gap - rect.height,
                peer.y + peer.height + gap,
            ] {
                if candidate >= self.y
                    && candidate + rect.height <= self.y + self.height
                    && candidate.abs_diff(rect.y) < y.abs_diff(rect.y)
                    && candidate.abs_diff(rect.y) <= gap as u32
                {
                    y = candidate;
                }
            }
        }
        Layout { x, y, ..rect }
    }

    /// First fit in reading order for a newly added card. A displaced peer
    /// instead picks the closest free slot. Try the old hole first on ties.
    fn available(
        &self,
        rect: Layout,
        placed: &[Layout],
        new: bool,
        hole: Option<Layout>,
    ) -> Layout {
        let gap = self.gap();
        let step = self.pitch() as usize;
        let right = self.x + self.width - rect.width;
        let bottom = self.y + self.height - rect.height;
        let score = |candidate: Layout| {
            let overlap: i64 = placed
                .iter()
                .map(|other| other.intersection(candidate))
                .sum();
            (overlap, if new { 0 } else { rect.distance(candidate) })
        };
        let grid = ((self.y + gap).min(bottom)..=bottom)
            .step_by(step)
            .flat_map(|y| {
                ((self.x + gap).min(right)..=right)
                    .step_by(step)
                    .map(move |x| Layout { x, y, ..rect })
            });
        let old_slot = hole
            .filter(|old| {
                !new && (self.x..=right).contains(&old.x) && (self.y..=bottom).contains(&old.y)
            })
            .map(|old| Layout {
                x: old.x,
                y: old.y,
                ..rect
            });
        let mut best = None;
        for candidate in old_slot.into_iter().chain(grid) {
            let value = score(candidate);
            if value.0 == 0 && new {
                return candidate;
            }
            if best.is_none_or(|(old, _)| value < old) {
                best = Some((value, candidate));
            }
        }
        // A non-grid layout can leave a usable space between existing cards.
        // Try their edges if no regular slot remains, then minimize overlap.
        if best.is_some_and(|((overlap, _), _)| overlap > 0) {
            let mut xs = vec![self.x, right, rect.x];
            let mut ys = vec![self.y, bottom, rect.y];
            for other in placed {
                xs.extend([other.x - rect.width, other.x + other.width]);
                ys.extend([other.y - rect.height, other.y + other.height]);
            }
            xs.sort_unstable();
            xs.dedup();
            ys.sort_unstable();
            ys.dedup();
            for y in ys.into_iter().filter(|y| (self.y..=bottom).contains(y)) {
                for &x in xs.iter().filter(|x| (self.x..=right).contains(x)) {
                    let candidate = Layout { x, y, ..rect };
                    let value = score(candidate);
                    if value.0 == 0 && new {
                        return candidate;
                    }
                    if best.is_none_or(|(old, _)| value < old) {
                        best = Some((value, candidate));
                    }
                }
            }
        }
        best.map_or(rect, |(_, layout)| layout)
    }
}

/// Reserve the stationary cards before fitting displaced peers. Dragging across
/// one row then changes only the touched cards, not the whole desktop.
pub fn arrange(screens: &[Screen], entries: &mut [Placement], hole: Option<Layout>) {
    let mut order: Vec<_> = (0..entries.len()).collect();
    order.sort_by_key(|&i| entries[i].priority);
    let mut placed = vec![Vec::<Layout>::new(); screens.len()];
    let mut pending = Vec::new();
    for index in order {
        let entry = &entries[index];
        let peers = &mut placed[entry.screen];
        if entry.priority == Priority::New
            || peers.iter().any(|peer| peer.intersection(entry.layout) > 0)
        {
            pending.push(index);
        } else {
            peers.push(entry.layout);
        }
    }
    for index in pending {
        let entry = &mut entries[index];
        let peers = &mut placed[entry.screen];
        entry.layout = screens[entry.screen].available(
            entry.layout,
            peers,
            entry.priority == Priority::New,
            hole,
        );
        peers.push(entry.layout);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn screen() -> Screen {
        Screen {
            name: "Primary".into(),
            x: 0,
            y: 0,
            width: 540,
            height: 800,
            scale: 1.0,
            text_size: 1.0,
        }
    }

    fn card(x: i32, priority: Priority) -> Placement {
        Placement {
            screen: 0,
            layout: Layout {
                x,
                y: 16,
                width: 160,
                height: 160,
            },
            priority,
        }
    }

    #[test]
    fn restore_preserves_the_work_area_offset_when_text_size_changes() {
        let mut monitor = Screen {
            x: -2560,
            y: 80,
            width: 2560,
            height: 1360,
            scale: 1.5,
            text_size: 1.25,
            ..screen()
        };
        let position = (10.0, 20.0);
        let size = (160.0, 160.0);
        let large = monitor.layout(size, position);
        assert_eq!(
            large,
            Layout {
                x: -2545,
                y: 110,
                width: 300,
                height: 300
            }
        );
        assert_eq!(monitor.relative(large.x, large.y), position);
        monitor.text_size = 1.0;
        assert_eq!(
            monitor.layout(size, (9000.0, 9000.0)),
            Layout {
                x: -240,
                y: 1200,
                width: 240,
                height: 240
            }
        );
        let snapped = monitor.snap(large, std::iter::empty());
        assert_eq!((snapped.x, snapped.y), (-2536, 104));
        assert_eq!(monitor.overlap(snapped), 90000);
    }

    #[test]
    fn new_cards_wrap_around_existing_positions() {
        let mut cards = [
            card(0, Priority::New),
            card(192, Priority::Existing),
            card(0, Priority::New),
            card(0, Priority::New),
        ];
        arrange(&[screen()], &mut cards, None);
        assert_eq!(
            cards.map(|p| (p.layout.x, p.layout.y)),
            [(16, 16), (192, 16), (368, 16), (16, 192)]
        );
    }

    #[test]
    fn a_drag_can_swap_with_a_peer_without_displacing_other_cards() {
        let mut cards = [
            card(192, Priority::Moving),
            card(192, Priority::Existing),
            card(368, Priority::Existing),
        ];
        arrange(
            &[screen()],
            &mut cards,
            Some(card(16, Priority::Existing).layout),
        );
        assert_eq!(cards.map(|p| p.layout.x), [192, 16, 368]);
    }

    #[test]
    fn a_drag_cannot_displace_a_locked_card() {
        let mut cards = [card(192, Priority::Moving), card(192, Priority::Locked)];
        arrange(
            &[screen()],
            &mut cards,
            Some(card(16, Priority::Existing).layout),
        );
        assert_eq!(cards.map(|p| p.layout.x), [16, 192]);
    }

    #[test]
    fn alignment_tracks_old_positions_and_the_far_edge_of_the_work_area() {
        let display = screen();
        let peer = card(47, Priority::Existing).layout;
        let mut next = card(216, Priority::Moving).layout;
        next.y = 24;
        let aligned = display.snap(next, [peer].into_iter());
        assert_eq!((aligned.x, aligned.y), (223, 16));
        next.x = 368;
        assert_eq!(display.snap(next, std::iter::empty()).x, 368);
        let wide = Screen {
            width: 605,
            ..display
        };
        next.x = 442;
        assert_eq!(wide.snap(next, std::iter::empty()).x, 429);
    }
}
