import XCTest
@testable import LucaDesktop

/// `Space f`: of two equal matches, the file nearer the project root wins.
@MainActor
final class FileFinderRankTests: XCTestCase {
    private func item(_ path: String) -> PaletteItem {
        PaletteItem(id: path, group: .choice, title: (path as NSString).lastPathComponent, detail: path,
                    penalty: Shell.fileDepthPenalty(path)) {}
    }

    func testRootFileRanksAboveNestedFileWithTheSameName() {
        let items = ["docs/tutorials/deep/README.md", "src/README.md", "README.md"].map(item)
        let ranked = PaletteModel.fuzzy(items, query: "readme").map(\.detail)
        XCTAssertEqual(ranked, ["README.md", "src/README.md", "docs/tutorials/deep/README.md"])
    }

    func testDepthPenaltyCountsFolders() {
        XCTAssertEqual(Shell.fileDepthPenalty("a.md"), 0)
        XCTAssertEqual(Shell.fileDepthPenalty("x/y/a.md"), 20)
    }
}
