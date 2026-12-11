import XCTest
@testable import LucaDesktop

final class ClientsTests: XCTestCase {
    private let listJSON = """
    {"kinds":[{"id":"graph","title":"clients.graph","summary":"GraphQL.","options":[],"optionsHint":"a base URL","rest":true,
               "address":"helper/clients/graph","instances":0},
              {"id":"rest","title":"clients.rest","summary":"HTTP.","options":[{"name":"baseURL","type":"string","description":"Base"}],
               "optionsHint":"a base URL, a port on this Mac, or baseURL=…","rest":true,"address":"helper/clients/rest","instances":1,
               "origin":{"kind":"builtin","tag":"built in","label":"built into Luca"}}],
     "instances":[{"key":"k1","id":"rest","title":"rest 127.0.0.1:4000","baseURL":"http://127.0.0.1:4000","rest":true,"by":"workbench",
                   "optionsText":"json=true","calls":2,"failures":1,"lastStatus":404,"lastAt":1700000000000,"address":"helper/clients/rest"}],
     "text":"1 in use · 2 calls"}
    """

    // The shape `GET /clients/<key>` sends, as the host test sees it.
    private let detailJSON = """
    {"instance":{"key":"k1","id":"rest","title":"rest","baseURL":null,"rest":true,"by":"project","optionsText":"default options",
                 "calls":1,"failures":0,"lastStatus":null,"lastAt":null,"address":"helper/clients/rest"},
     "summary":"HTTP REST client.",
     "methods":[{"name":"get","signature":"get(url: string): Promise<any>","description":"Send a GET.","params":[],"returns":"Promise<any>","argsHint":"x","askArgs":true}],
     "log":[{"id":"r1","kind":"http","at":1,"ok":true,"pending":false,"method":"GET","url":"/bikes","fullUrl":"http://x/bikes",
             "line":"GET /bikes {\\"color\\":\\"red\\"}","status":200,"statusText":"OK","statusClass":"2xx","ms":12,"cached":false,"error":null,
             "requestHeaders":[{"name":"Authorization","value":"[redacted]"}],
             "params":{"kind":"json","text":"{}","tree":{"type":"Object","text":"{color}","children":[{"key":"color","type":"string","text":"red"}]}},
             "body":{"kind":"empty","text":"","tree":null},
             "responseHeaders":[],"response":{"kind":"text","text":"hi","tree":null}},
            {"id":"e1","kind":"event","at":0,"ok":true,"pending":false,"name":"message","text":"hello"}],
     "consoleSession":"client-k1"}
    """

    func testDecodesTheList() throws {
        let v = try JSONDecoder().decode(WorkbenchClients.self, from: Data(listJSON.utf8))
        XCTAssertEqual(v.kinds[1].origin?.tag, "built in")
        XCTAssertNil(v.kinds[0].origin)
        XCTAssertEqual(v.instances[0].lastStatus, 404)
        XCTAssertTrue(v.kinds[1].rest)
    }

    func testRowsAreInstancesThenTheRegistry() throws {
        let v = try JSONDecoder().decode(WorkbenchClients.self, from: Data(listJSON.utf8))
        let rows = ClientsContent.rows(v)
        XCTAssertEqual(rows.count, 3)
        guard case .instance(let first) = rows[0], case .kind(let second) = rows[1] else { return XCTFail("order") }
        XCTAssertEqual(first.key, "k1")
        XCTAssertEqual(second.id, "graph")
        XCTAssertTrue(ClientsContent.same(rows[1], rows[1]))
        XCTAssertFalse(ClientsContent.same(rows[0], rows[1]))
    }

    func testDecodesADetailWithHTTPAndEventEntries() throws {
        let d = try JSONDecoder().decode(WorkbenchClientDetail.self, from: Data(detailJSON.utf8))
        XCTAssertNil(d.instance.baseURL)
        XCTAssertEqual(d.log[0].line, #"GET /bikes {"color":"red"}"#)
        XCTAssertEqual(d.log[0].requestHeaders?.first?.value, "[redacted]")
        XCTAssertEqual(d.log[0].params?.tree?.children?.count, 1)
        XCTAssertEqual(d.log[1].kind, "event")
        XCTAssertNil(d.log[1].method)
        XCTAssertEqual(d.consoleSession, "client-k1")
    }

    func testAClientLogFrameDecodes() throws {
        let frame = #"{"type":"clientLog","key":"k1","entry":{"id":"r2","kind":"http","at":5,"ok":true,"pending":true,"method":"POST","url":"/x","statusClass":"pending"},"at":5}"#
        let event = try JSONDecoder().decode(WorkbenchEvent.self, from: Data(frame.utf8))
        XCTAssertEqual(event.key, "k1")
        XCTAssertEqual(event.entry?.pending, true)
        XCTAssertNil(event.entry?.status)
    }

    func testMergeReplacesByIdOrPutsOnTop() {
        let a = WorkbenchClientLogEntry(id: "a", kind: "http", at: 1, ok: true, pending: true)
        let b = WorkbenchClientLogEntry(id: "b", kind: "http", at: 2, ok: true, pending: false)
        var log = ClientContent.merge([], a)
        log = ClientContent.merge(log, b)
        XCTAssertEqual(log.map(\.id), ["b", "a"])
        let done = WorkbenchClientLogEntry(id: "a", kind: "http", at: 1, ok: false, pending: false)
        log = ClientContent.merge(log, done)
        XCTAssertEqual(log.map(\.id), ["b", "a"])
        XCTAssertEqual(log[1].pending, false)
        // The log keeps its limit, dropping the oldest.
        XCTAssertEqual(ClientContent.merge(log, WorkbenchClientLogEntry(id: "c", kind: "http", at: 3, ok: true, pending: false), limit: 2).map(\.id), ["c", "b"])
    }

    func testAddressAndKeys() {
        XCTAssertEqual(TileURI("luca://shop/clients")?.kindKey, "luca-clients")
        XCTAssertEqual(ClientContent.address(project: "shop", key: "k1").kindKey, "luca-client")
        XCTAssertEqual(ClientContent.address(project: "shop", key: "k1").id, "k1")
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        XCTAssertEqual(map.binding(for: "luca.clients")?.scope, .leader)
        for action in ["lucaClients.down", "lucaClients.up", "lucaClients.new", "lucaClients.open", "lucaClients.inspect",
                       "lucaClients.remove", "lucaClients.reload", "lucaClients.restart"] {
            XCTAssertEqual(map.binding(for: action)?.kind, "luca-clients", action)
        }
        for action in ["lucaClient.next", "lucaClient.prev", "lucaClient.toggle", "lucaClient.send", "lucaClient.again",
                       "lucaClient.call", "lucaClient.console", "lucaClient.inspect", "lucaClient.clear", "lucaClient.headers",
                       "lucaClient.view", "lucaClient.clients", "lucaClient.reload", "lucaClient.restart"] {
            XCTAssertEqual(map.binding(for: action)?.kind, "luca-client", action)
        }
        for verb in ["new", "remove"] { XCTAssertNotNil(CommandCatalog.verb(verb, kind: "luca-clients"), verb) }
        for verb in ["send", "call"] { XCTAssertNotNil(CommandCatalog.verb(verb, kind: "luca-client"), verb) }
    }
}
