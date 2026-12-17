import XCTest
@testable import LucaDesktop

final class BundledPortfolioTests: XCTestCase {
    private var root: URL!
    private var source: URL { root.appendingPathComponent("bundle") }
    private var target: URL { root.appendingPathComponent("portfolio") }

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("bundled-portfolio-\(UUID().uuidString)")
        try put("portfolio.yml", "roots: [a]", in: source)
        try put("features/portfolio.ts", "v1", in: source)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func put(_ rel: String, _ text: String, in base: URL) throws {
        let url = base.appendingPathComponent(rel)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try text.write(to: url, atomically: true, encoding: .utf8)
    }

    private func read(_ rel: String) throws -> String {
        try String(contentsOf: target.appendingPathComponent(rel), encoding: .utf8)
    }

    func testInstallsThenStaysCurrent() throws {
        let first = try BundledPortfolio.install(from: source, to: target)
        XCTAssertEqual(first, ["portfolio.yml": .installed, "features/portfolio.ts": .installed])
        XCTAssertEqual(try read("features/portfolio.ts"), "v1")
        let again = try BundledPortfolio.install(from: source, to: target)
        XCTAssertEqual(again, ["portfolio.yml": .current, "features/portfolio.ts": .current])
    }

    func testUpdatesUntouchedFilesAndKeepsChangedOnes() throws {
        _ = try BundledPortfolio.install(from: source, to: target)
        try put("portfolio.yml", "roots: [mine]", in: target)
        try put("portfolio.yml", "roots: [b]", in: source)
        try put("features/portfolio.ts", "v2", in: source)

        let results = try BundledPortfolio.install(from: source, to: target)
        XCTAssertEqual(results["features/portfolio.ts"], .updated)
        XCTAssertEqual(results["portfolio.yml"], .kept)
        XCTAssertEqual(try read("features/portfolio.ts"), "v2")
        XCTAssertEqual(try read("portfolio.yml"), "roots: [mine]")
    }

    func testAFileThatWasThereFirstIsKept() throws {
        try put("features/portfolio.ts", "hand made", in: target)
        let results = try BundledPortfolio.install(from: source, to: target)
        XCTAssertEqual(results["features/portfolio.ts"], .kept)
        XCTAssertEqual(try read("features/portfolio.ts"), "hand made")
    }

    func testPortfolioIdIsNeverGivenToAFolder() {
        var list = ProjectList()
        let entry = list.add(path: "/tmp/x/luca-portfolio", now: Date())
        XCTAssertNotEqual(entry.id, PortfolioProject.id)
        XCTAssertEqual(PortfolioProject.newChat.description, "luca://luca-portfolio/chat/new?assistant=lucaPortfolio")
    }

    @MainActor
    func testHubKnowsThePortfolioWithoutListingIt() {
        XCTAssertEqual(ProjectHub.shared.project(PortfolioProject.id)?.path, BundledPortfolio.destination.path)
        XCTAssertFalse(ProjectHub.shared.recent.contains { $0.id == PortfolioProject.id })
    }

    private func portfolioEvent(_ body: String) throws -> WorkbenchEvent {
        try JSONDecoder().decode(WorkbenchEvent.self, from: Data(body.utf8))
    }

    func testCopyEventBecomesCopyRequests() throws {
        let event = try portfolioEvent(#"{"type":"event","registry":"features","id":"portfolio","name":"copy","args":[{"target":"/p/poker","changes":[{"registry":"features","id":"microsoftGraph","file":"/p/shop/features/microsoft-graph.ts","root":"/p/shop"},{"registry":"commands","id":"x","file":"relative.ts","root":"/p/shop"}],"replaces":["/p/poker/features/microsoft-graph.ts"]}]}"#)
        let copy = try XCTUnwrap(PortfolioCopy(event: event))
        XCTAssertEqual(copy.target, "/p/poker")
        var expected = ChangeRequest(route: "borrow", op: "copy", registry: "features", id: "microsoftGraph", file: "/p/shop/features/microsoft-graph.ts", root: "/p/shop")
        // Only the file the person was told about may be replaced.
        expected.overwrite = .files(["/p/poker/features/microsoft-graph.ts"])
        XCTAssertEqual(copy.changes, [expected])
    }

    func testOtherEventsAreNotCopies() throws {
        XCTAssertNil(PortfolioCopy(event: try portfolioEvent(#"{"type":"event","registry":"features","id":"other","name":"copy","args":[{"target":"/p","changes":[]}]}"#)))
        XCTAssertNil(PortfolioCopy(event: try portfolioEvent(#"{"type":"canvas-open","id":"c1"}"#)))
    }
}
