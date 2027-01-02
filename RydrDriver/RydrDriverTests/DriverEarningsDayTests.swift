import XCTest
@testable import RydrDriver

final class DriverEarningsDayTests: XCTestCase {
    @MainActor
    func testLocalResetAcrossMidnightAndDaylightSaving() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "America/New_York"))
        let formatter = ISO8601DateFormatter()
        for (now, expected) in [
            ("2027-01-12T05:00:59Z", "2027-01-12T05:01:00Z"),
            ("2027-03-14T05:01:00Z", "2027-03-15T04:01:00Z"),
            ("2027-11-07T04:01:00Z", "2027-11-08T05:01:00Z")
        ] {
            let date = try XCTUnwrap(formatter.date(from: now))
            let reset = try XCTUnwrap(formatter.date(from: expected))
            XCTAssertEqual(DriverEarningsDay.nextReset(after: date, calendar: calendar), reset)
            XCTAssertEqual(DriverEarningsDay.start(at: reset, calendar: calendar), reset)
            XCTAssertLessThan(DriverEarningsDay.start(at: reset.addingTimeInterval(-1), calendar: calendar), reset)
        }
    }
}
