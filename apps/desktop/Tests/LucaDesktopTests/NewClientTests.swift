import XCTest
@testable import LucaDesktop

final class NewClientTests: XCTestCase {
    private func call(_ id: String, _ name: String, group: String = "bikes", summary: String = "") -> WorkbenchAPISpec.Call {
        let parts = id.split(separator: " ").map(String.init)
        return .init(id: id, method: parts[0], path: parts[1], name: name, summary: summary, group: group, deprecated: false)
    }

    func testDecodesWhatTheHostSends() throws {
        let spec = try JSONDecoder().decode(WorkbenchAPISpec.self, from: Data(#"{"url":"https://x.com/openapi.json","title":"Bikes","version":"1","description":"","baseURL":"","suggestedName":"bikes","count":1,"calls":[{"id":"GET /bikes","method":"GET","path":"/bikes","name":"listBikes","summary":"","group":"bikes","deprecated":false}],"text":"1 call in 1 group"}"#.utf8))
        XCTAssertEqual(spec.calls.first?.name, "listBikes")
        let done = try JSONDecoder().decode(WorkbenchNewClientWritten.self, from: Data(#"{"ok":true,"id":"bikes","key":null,"written":["p/clients/bikes.ts"],"restart":true,"text":"Wrote"}"#.utf8))
        XCTAssertNil(done.key)
        XCTAssertEqual(done.restart, true)
    }

    func testFilterNeedsEveryWordAnywhere() {
        let calls = [call("GET /bikes", "listBikes", summary: "All the bikes"), call("POST /bikes", "createBike"), call("GET /shops", "listShops", group: "shops")]
        XCTAssertEqual(NewClientContent.matching(calls, "").count, 3)
        XCTAssertEqual(NewClientContent.matching(calls, "get BIKES").map(\.name), ["listBikes"])
        XCTAssertEqual(NewClientContent.matching(calls, "shops").map(\.name), ["listShops"])
        XCTAssertEqual(NewClientContent.matching(calls, "", only: ["POST /bikes"]).map(\.name), ["createBike"])
        XCTAssertEqual(NewClientContent.matching(calls, "get", only: ["POST /bikes"]), [])
    }

    func testTogglePicksAllUntilAllArePicked() {
        XCTAssertEqual(NewClientContent.toggled(["a"], ["a", "b"]), ["a", "b"])
        XCTAssertEqual(NewClientContent.toggled(["a", "b", "c"], ["a", "b"]), ["c"])
    }

    func testAddressKeysAndVerbs() {
        let uri = NewClientContent.address(project: "shop", url: "https://x.com/openapi.json?v=1&b=2")
        XCTAssertEqual(uri.kindKey, "luca-new-client")
        // The spec's own query survives a saved layout.
        XCTAssertEqual(TileURI(uri.description)?.option("url"), "https://x.com/openapi.json?v=1&b=2")
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        for action in ["down", "up", "toggle", "all", "group", "filter", "picked", "rename", "name", "baseURL", "code", "write", "url", "clients", "reload", "restart"] {
            XCTAssertEqual(map.binding(for: "lucaNewClient.\(action)")?.kind, "luca-new-client", action)
        }
        XCTAssertEqual(map.binding(for: "lucaClients.create")?.kind, "luca-clients")
        for verb in ["spec", "pick", "filter", "name", "base", "write"] { XCTAssertNotNil(CommandCatalog.verb(verb, kind: "luca-new-client"), verb) }
        XCTAssertNotNil(CommandCatalog.verb("new-client", kind: nil))
    }
}
