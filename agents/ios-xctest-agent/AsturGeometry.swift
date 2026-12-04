import CoreGraphics

// Numbers taken from XCUITest frames. Kept apart from the XCTest code so the
// conversions can be compiled and checked on their own.

struct AsturPoint: Equatable {
    let x: Int
    let y: Int

    func toDictionary() -> [String: Int] {
        [
            "x": x,
            "y": y
        ]
    }
}

struct AsturBounds: Equatable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int

    static let zero = AsturBounds(x: 0, y: 0, width: 0, height: 0)

    func toDictionary() -> [String: Int] {
        [
            "x": x,
            "y": y,
            "width": width,
            "height": height
        ]
    }
}

enum AsturGeometry {
    /// No screen is a billion points wide. Anything past this is a placeholder
    /// value, and clamping keeps `Int(_:)` from trapping on it.
    static let coordinateLimit: CGFloat = 1_000_000_000

    /// XCUITest reports `CGRect.null` (an infinite origin) for an element it
    /// cannot place, and sometimes infinite or NaN sizes while a screen is
    /// still loading. Such a frame has no position to report or tap.
    static func isMeasurable(_ frame: CGRect) -> Bool {
        frame.origin.x.isFinite
            && frame.origin.y.isFinite
            && frame.size.width.isFinite
            && frame.size.height.isFinite
            && !frame.isInfinite
    }

    /// `Int(_:)` traps on infinity, NaN and anything past `Int.max`, which
    /// takes the whole XCUITest runner down with it.
    static func safeInt(_ value: CGFloat, rounding rule: FloatingPointRoundingRule = .toNearestOrAwayFromZero) -> Int {
        guard value.isFinite else {
            return 0
        }

        return Int(min(max(value.rounded(rule), -coordinateLimit), coordinateLimit))
    }

    static func bounds(_ frame: CGRect) -> AsturBounds {
        guard isMeasurable(frame) else {
            return .zero
        }

        return AsturBounds(
            x: safeInt(frame.minX),
            y: safeInt(frame.minY),
            width: max(0, safeInt(frame.width)),
            height: max(0, safeInt(frame.height))
        )
    }

    /// Whether a frame can be seen inside `viewport`. `ifViewportUnknown` is
    /// the answer when the viewport itself is empty or not measurable, as the
    /// app frame is while the app is still launching.
    static func isShown(_ frame: CGRect, in viewport: CGRect, ifViewportUnknown: Bool) -> Bool {
        guard isMeasurable(frame), !frame.isEmpty else {
            return false
        }

        if viewport.isEmpty || !isMeasurable(viewport) {
            return ifViewportUnknown
        }

        return frame.intersects(viewport)
    }

    /// Keeps a point inside the app's frame. When the frame itself is not a
    /// usable rectangle there is nothing to clamp to, so the point is only
    /// kept off negative coordinates.
    static func clamp(_ point: AsturPoint, to frame: CGRect) -> AsturPoint {
        guard isMeasurable(frame), !frame.isEmpty else {
            return AsturPoint(x: max(0, point.x), y: max(0, point.y))
        }

        let maxX = max(1, safeInt(frame.maxX, rounding: .down) - 1)
        let maxY = max(1, safeInt(frame.maxY, rounding: .down) - 1)

        return AsturPoint(
            x: min(max(0, point.x), maxX),
            y: min(max(0, point.y), maxY)
        )
    }

    /// `usleep` takes microseconds as a UInt32, which a large millisecond
    /// value overflows (and `* 1_000` can overflow Int first). Bounded to just
    /// over an hour, far past any wait a command allows.
    static func microseconds(milliseconds: Int, minimum: Int = 0) -> UInt32 {
        UInt32(min(max(minimum, milliseconds), 4_000_000) * 1_000)
    }
}
