// Compiled together with the iOS agent's AsturGeometry.swift by
// tests/ios-agent-geometry.test.ts. Prints "ok" or one failed check per line.
import CoreGraphics

var failures: [String] = []

func expect<T: Equatable>(_ actual: T, _ expected: T, _ name: String) {
    if actual != expected {
        failures.append("\(name): expected \(expected), got \(actual)")
    }
}

let nan = CGFloat.nan
let inf = CGFloat.infinity
let screen = CGRect(x: 0, y: 0, width: 402, height: 874)

// Frames XCUITest reports for elements it cannot place: no crash, no position.
expect(AsturGeometry.bounds(.null), .zero, "null frame")
expect(AsturGeometry.bounds(.infinite), .zero, "infinite frame")
expect(AsturGeometry.bounds(CGRect(x: inf, y: 10, width: 20, height: 20)), .zero, "infinite x")
expect(AsturGeometry.bounds(CGRect(x: 10, y: -inf, width: 20, height: 20)), .zero, "negative infinite y")
expect(AsturGeometry.bounds(CGRect(x: 10, y: 10, width: inf, height: 20)), .zero, "infinite width")
expect(AsturGeometry.bounds(CGRect(x: nan, y: 10, width: 20, height: 20)), .zero, "NaN x")
expect(AsturGeometry.bounds(CGRect(x: 10, y: 10, width: 20, height: nan)), .zero, "NaN height")

// Finite but past Int: clamped, not trapped.
expect(
    AsturGeometry.bounds(CGRect(x: 1e20, y: -1e20, width: 1e30, height: 5)),
    AsturBounds(x: 1_000_000_000, y: -1_000_000_000, width: 1_000_000_000, height: 5),
    "huge finite frame"
)

// Ordinary frames round exactly as before.
expect(
    AsturGeometry.bounds(CGRect(x: 10.4, y: 20.5, width: 100.5, height: 0.4)),
    AsturBounds(x: 10, y: 21, width: 101, height: 0),
    "fractional frame"
)
expect(
    AsturGeometry.bounds(CGRect(x: -30, y: 900, width: 50, height: 60)),
    AsturBounds(x: -30, y: 900, width: 50, height: 60),
    "off-screen frame keeps its position"
)

expect(AsturGeometry.safeInt(inf), 0, "safeInt infinity")
expect(AsturGeometry.safeInt(-inf), 0, "safeInt negative infinity")
expect(AsturGeometry.safeInt(nan), 0, "safeInt NaN")
expect(AsturGeometry.safeInt(CGFloat.greatestFiniteMagnitude), 1_000_000_000, "safeInt max")
expect(AsturGeometry.safeInt(873.9, rounding: .down), 873, "safeInt rounding down")

// Visibility.
let button = CGRect(x: 20, y: 100, width: 80, height: 44)
expect(AsturGeometry.isShown(button, in: screen, ifViewportUnknown: false), true, "on-screen element")
expect(AsturGeometry.isShown(CGRect(x: 0, y: 2_000, width: 80, height: 44), in: screen, ifViewportUnknown: true), false, "below the screen")
expect(AsturGeometry.isShown(.zero, in: screen, ifViewportUnknown: true), false, "empty frame")
expect(AsturGeometry.isShown(.null, in: screen, ifViewportUnknown: true), false, "null frame")
expect(AsturGeometry.isShown(.infinite, in: screen, ifViewportUnknown: true), false, "infinite frame")
expect(AsturGeometry.isShown(CGRect(x: 0, y: 0, width: 10, height: nan), in: screen, ifViewportUnknown: true), false, "NaN height")
expect(AsturGeometry.isShown(button, in: .zero, ifViewportUnknown: true), true, "unknown viewport, tree")
expect(AsturGeometry.isShown(button, in: .zero, ifViewportUnknown: false), false, "unknown viewport, element")
expect(AsturGeometry.isShown(button, in: .null, ifViewportUnknown: true), true, "null viewport, tree")
expect(AsturGeometry.isShown(button, in: .infinite, ifViewportUnknown: false), false, "infinite viewport, element")

// Clamping a tap point.
expect(AsturGeometry.clamp(AsturPoint(x: 200, y: 400), to: screen), AsturPoint(x: 200, y: 400), "point inside")
expect(AsturGeometry.clamp(AsturPoint(x: 900, y: -5), to: screen), AsturPoint(x: 401, y: 0), "point outside")
expect(AsturGeometry.clamp(AsturPoint(x: 200, y: 400), to: .null), AsturPoint(x: 200, y: 400), "null app frame")
expect(AsturGeometry.clamp(AsturPoint(x: -3, y: 400), to: .infinite), AsturPoint(x: 0, y: 400), "infinite app frame")
expect(AsturGeometry.clamp(AsturPoint(x: 200, y: 400), to: CGRect(x: 0, y: 0, width: 1e30, height: 1e30)), AsturPoint(x: 200, y: 400), "huge app frame")

// Sleep durations.
expect(AsturGeometry.microseconds(milliseconds: 250, minimum: 30), UInt32(250_000), "interval")
expect(AsturGeometry.microseconds(milliseconds: 5, minimum: 30), UInt32(30_000), "interval minimum")
expect(AsturGeometry.microseconds(milliseconds: Int.max, minimum: 30), UInt32(4_000_000_000), "interval maximum")
expect(AsturGeometry.microseconds(milliseconds: -10), UInt32(0), "negative interval")

print(failures.isEmpty ? "ok" : failures.joined(separator: "\n"))
