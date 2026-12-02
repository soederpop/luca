import XCTest
@testable import LucaDesktop

/// `Space Space` starts short: the project in focus and a few recent ones.
final class PaletteScopeTests: XCTestCase {
    private let recent = (1...12).map { (id: "p\($0)", label: "proj\($0)") } + [(id: "shop", label: "shop")]

    func testEmptyQueryListsFiveRecentAndExpandsOnlyTheCurrent() {
        let scope = PaletteModel.allScope(recent: recent, current: "p2", query: "")
        XCTAssertEqual(scope.projects, ["p1", "p2", "p3", "p4", "p5"])
        XCTAssertEqual(scope.expanded, ["p2"])
        XCTAssertFalse(scope.actions)
    }

    /// The project in focus is listed even when it is not recent.
    func testCurrentOlderProjectIsAddedToTheShortList() {
        let scope = PaletteModel.allScope(recent: recent, current: "shop", query: "  ")
        XCTAssertEqual(scope.projects.last, "shop")
        XCTAssertEqual(scope.projects.count, 6)
    }

    func testNoCurrentProjectExpandsNothing() {
        let scope = PaletteModel.allScope(recent: recent, current: nil, query: "")
        XCTAssertTrue(scope.expanded.isEmpty)
    }

    /// Typing lists everything and expands each project a word starts.
    func testTypingExpandsNamedProjectsAndListsActions() {
        let scope = PaletteModel.allScope(recent: recent, current: "p2", query: "shop docs")
        XCTAssertEqual(scope.projects.count, recent.count)
        XCTAssertEqual(scope.expanded, ["p2", "shop"])
        XCTAssertTrue(scope.actions)
    }

    /// One letter is too short to pick a project.
    func testOneLetterDoesNotExpand() {
        let scope = PaletteModel.allScope(recent: recent, current: nil, query: "s")
        XCTAssertTrue(scope.expanded.isEmpty)
        XCTAssertFalse(scope.actions)
    }
}
