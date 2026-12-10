import XCTest
@testable import LucaDesktop

/// Where tile captures go, what they are called, and the box they cover.
final class TileCaptureTests: XCTestCase {
    private let home = "/Users/me"

    func testDefaultIsTheDesktopFolder() {
        let folder = CapturePlan.folder(.init(), project: nil, home: home) { _ in false }
        XCTAssertEqual(folder, "/Users/me/Desktop/screen-captures")
    }

    func testProjectFolderWinsWhenItExists() {
        let folder = CapturePlan.folder(.init(), project: "/code/app", home: home) { $0 == "/code/app/screen-captures" }
        XCTAssertEqual(folder, "/code/app/screen-captures")
    }

    func testProjectWithoutTheFolderUsesTheDefault() {
        let folder = CapturePlan.folder(.init(), project: "/code/app", home: home) { _ in false }
        XCTAssertEqual(folder, "/Users/me/Desktop/screen-captures")
    }

    func testSettingsTurnTheProjectFolderOffAndMoveTheDefault() {
        let settings = CapturePlan.settings(yaml: """
        fonts:
          mono: Menlo
        screenCaptures:
          dir: ~/Pictures/caps
          projectFolder: false
        """)
        XCTAssertEqual(settings, .init(dir: "~/Pictures/caps", projectFolder: false))
        let folder = CapturePlan.folder(settings, project: "/code/app", home: home) { _ in true }
        XCTAssertEqual(folder, "/Users/me/Pictures/caps")
    }

    func testNoSectionIsTheDefault() {
        XCTAssertEqual(CapturePlan.settings(yaml: "fonts:\n  mono: Menlo\n"), .init())
        XCTAssertEqual(CapturePlan.settings(yaml: "not: [valid"), .init())
    }

    func testFileNameIsSafe() {
        let date = DateComponents(calendar: .current, year: 2026, month: 12, day: 9, hour: 1, minute: 45, second: 1).date!
        XCTAssertEqual(CapturePlan.fileName(label: "my app", what: "luca-chat", date: date, ext: "png"),
                       "my-app-luca-chat-2026-12-09-014501.png")
    }

    /// AppKit frames start at the bottom left; the box starts at the top left.
    func testBoxCoversTheGroupInTopLeftPoints() {
        let box = CapturePlan.box([CGRect(x: 0, y: 500, width: 400, height: 300),
                                   CGRect(x: 400, y: 400, width: 200, height: 400)], mainHeight: 1000)
        XCTAssertEqual(box, CGRect(x: 0, y: 200, width: 600, height: 400))
    }

    func testEvenPixelSizes() {
        XCTAssertEqual(CapturePlan.even(801), 800)
        XCTAssertEqual(CapturePlan.even(0.4), 2)
    }

    /// A toggle says what it did; the mic turned on mid-movie waits for the next one.
    @MainActor
    func testSoundNote() {
        let recorder = TileCapture.shared
        XCTAssertEqual(Shell.soundNote(true, on: false, recorder: recorder), "The Mac's sound in movies: off")
        XCTAssertEqual(Shell.soundNote(false, on: true, recorder: recorder), "The mic in movies: on")
    }
}
