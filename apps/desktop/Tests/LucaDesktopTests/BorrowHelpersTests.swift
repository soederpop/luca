import XCTest
@testable import LucaDesktop

final class BorrowHelpersTests: XCTestCase {
    private let ownOrigin = WorkbenchOrigin(kind: "own", tag: "own", label: "this project",
                                            file: "/x/a b/features/greeter.ts", dir: "/x/a b/features", root: "/x/a b", plugin: nil)

    func testCopyAndBorrowComeFromTheOrigin() {
        let copy = ChangeRequest.copy(registry: "features", id: "greeter", origin: ownOrigin)
        XCTAssertEqual(copy?.op, "copy")
        XCTAssertEqual(copy?.root, "/x/a b")
        let borrow = ChangeRequest.borrow(registry: "features", origin: ownOrigin)
        XCTAssertEqual(borrow?.op, "borrow")
        XCTAssertEqual(borrow?.dir, "/x/a b/features")
        XCTAssertNil(borrow?.file)
        let builtIn = WorkbenchOrigin(kind: "builtin", tag: "built in", label: "built into Luca", file: nil, dir: nil, root: nil, plugin: nil)
        XCTAssertNil(ChangeRequest.copy(registry: "features", id: "fs", origin: builtIn))
        XCTAssertNil(ChangeRequest.borrow(registry: "features", origin: builtIn))
    }

    func testRemoveIsOnlyForTheProjectsOwnFiles() throws {
        let own = TakeSource(project: "b", registry: "features", id: "greeter", origin: ownOrigin)
        XCTAssertNil(own.removeRefusal)
        let request = try XCTUnwrap(ChangeRequest.remove(registry: "features", id: "greeter", origin: ownOrigin))
        XCTAssertEqual(request.route, "borrow")
        XCTAssertEqual(request.op, "remove")
        XCTAssertNil(request.file, "the host finds the file: a request names only the helper")

        let origin = { (kind: String, file: String?) in
            WorkbenchOrigin(kind: kind, tag: kind, label: kind, file: file, dir: nil, root: nil, plugin: nil)
        }
        for kind in ["borrowed", "plugin", "home", "builtin"] {
            let other = origin(kind, "/x/features/greeter.ts")
            XCTAssertNil(ChangeRequest.remove(registry: "features", id: "greeter", origin: other), kind)
            XCTAssertNotNil(TakeSource(project: "b", registry: "features", id: "greeter", origin: other).removeRefusal, kind)
        }
        // Registered by code: own, but no file to delete.
        XCTAssertNil(ChangeRequest.remove(registry: "features", id: "greeter", origin: origin("own", nil)))
        XCTAssertNotNil(TakeSource(project: "b", registry: "features", id: "greeter", origin: origin("own", nil)).removeRefusal)
        XCTAssertNotNil(TakeSource(project: "b", registry: "features", id: "greeter", origin: nil).removeRefusal)
    }

    func testTheBodySkipsTheRouteAndEmptyFields() throws {
        var request = ChangeRequest(route: "plugins", op: "on", name: "example-plugin")
        let body = { try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any]) }
        let json = try body()
        XCTAssertEqual(json["op"] as? String, "on")
        XCTAssertEqual(json["name"] as? String, "example-plugin")
        XCTAssertEqual(json["overwrite"] as? Bool, false)
        XCTAssertNil(json["route"])
        XCTAssertNil(json["file"])
        request.overwrite = .all
        XCTAssertEqual(try body()["overwrite"] as? Bool, true)
        request.overwrite = .files(["/b/features/x.ts"])
        XCTAssertEqual(try body()["overwrite"] as? [String], ["/b/features/x.ts"])
    }

    func testRegistryCardsWearTheOriginTagAndKnowTheirHelper() throws {
        let json = """
        {"stacks":[{"id":"commands","title":"commands","cards":[
          {"id":"commands.wave","title":"wave","subtitle":"","preview":"","badge":"project","address":"command/wave",
           "origin":{"kind":"borrowed","tag":"borrowed · a","label":"borrowed from ~/a/commands","file":"/a/commands/wave.ts","dir":"/a/commands","root":"/a"}},
          {"id":"commands.help","title":"help","subtitle":"","preview":"","address":"command/help",
           "origin":{"kind":"builtin","tag":"built in","label":"built into Luca"}}]}]}
        """
        let reply = try JSONDecoder().decode(WorkbenchStacks.self, from: Data(json.utf8))
        let cards = RegistryContent.indexStacks(reply, project: "b")[0].cards
        XCTAssertEqual(cards[0].badge, "borrowed · a")
        XCTAssertEqual(cards[0].badgeTone, "borrowed")
        XCTAssertEqual(cards[1].badge, "built in")
        XCTAssertEqual(cards[1].badgeTone, "builtin")
        let sources = RegistryContent.takeSources(reply, project: "b")
        XCTAssertEqual(sources["commands.wave"]?.registry, "commands")
        XCTAssertEqual(sources["commands.wave"]?.id, "wave")
        XCTAssertEqual(sources["commands.wave"]?.origin?.dir, "/a/commands")
        XCTAssertEqual(sources["commands.wave"]?.project, "b")
    }

    func testAnOlderHostWithNoOriginKeepsTheBadge() throws {
        let json = """
        {"stacks":[{"id":"features","title":"features","cards":[{"id":"features.x","title":"x","subtitle":"","preview":"","badge":"project","address":"helper/features/x"}]}]}
        """
        let reply = try JSONDecoder().decode(WorkbenchStacks.self, from: Data(json.utf8))
        let card = RegistryContent.indexStacks(reply, project: "b")[0].cards[0]
        XCTAssertEqual(card.badge, "project")
        XCTAssertNil(card.badgeTone)
    }

    func testTheHostsAnswerIsALineOrAQuestion() throws {
        let decode = { (json: String) in try JSONDecoder().decode(WorkbenchChangeAnswer.self, from: Data(json.utf8)) }
        let made = try decode(#"{"ok":true,"op":"on","written":["~/b/luca.yml"],"restart":true,"text":"x is on, saved to luca.yml"}"#)
        XCTAssertTrue(made.ok)
        XCTAssertNil(made.question)
        let asked = try decode(#"{"ok":false,"op":"copy","question":"Replace features/x.ts?"}"#)
        XCTAssertFalse(asked.ok)
        XCTAssertEqual(asked.question, "Replace features/x.ts?")
    }

    func testPluginRowsAndWhatTTurnsThemInto() throws {
        let json = """
        {"listed":[{"entry":"example-plugin","source":"luca.yml"},{"entry":"gone","source":".env"}],"problem":null,"pluginsDir":"~/.luca/plugins","pluginsDirIsDefault":true,
         "loaded":["example-plugin"],
         "plugins":[{"name":"example-plugin","path":"/h/.luca/plugins/example-plugin","display":"~/.luca/plugins/example-plugin","link":true,
           "target":"~/@luca/plugins/example-plugin","isThisProject":false,"entry":"luca.plugin.ts","on":true,"source":"luca.yml","loaded":true,
           "entryValue":"example-plugin","adds":[],"addsText":"luca.plugin.ts attach()"},
           {"name":"other","path":"/h/.luca/plugins/other","display":"~/.luca/plugins/other","link":false,"target":"~/.luca/plugins/other",
           "isThisProject":false,"entry":null,"on":false,"source":null,"loaded":false,"entryValue":"other","adds":[{"type":"features","names":["x"]}],"addsText":"1 feature"}],
         "missing":[{"entry":"gone","source":".env","resolved":null,"note":"not found"}],
         "cliFile":"~/b/luca.cli.ts","cliExists":true,
         "borrowed":[{"id":"commands:/a/commands","type":"commands","directory":"/a/commands","display":"~/a/commands","exists":true,"helpers":["wave"]}]}
        """
        let info = try JSONDecoder().decode(WorkbenchPlugins.self, from: Data(json.utf8))
        let rows = PluginsContent.rows(info)
        XCTAssertEqual(rows.map(\.id), ["plugin:example-plugin", "plugin:other", "missing:gone", "borrowed:commands:/a/commands"])
        XCTAssertEqual(rows[0].toggle, ChangeRequest(route: "plugins", op: "off", name: "example-plugin"))
        XCTAssertEqual(rows[1].toggle, ChangeRequest(route: "plugins", op: "on", name: "other"))
        XCTAssertEqual(rows[2].toggle, ChangeRequest(route: "plugins", op: "off", name: "gone", entry: "gone"))
        // `p`: a shared plugin, or one that is off, goes to .env; a private one to luca.yml.
        XCTAssertEqual(info.plugins.map { PluginsContent.privacy($0).op }, ["private", "private"])
        let hidden = try JSONDecoder().decode(WorkbenchPlugins.self, from: Data(json.replacingOccurrences(of: #""source":"luca.yml","loaded""#, with: #""source":".env","loaded""#).utf8))
        XCTAssertEqual(PluginsContent.privacy(hidden.plugins[0]), ChangeRequest(route: "plugins", op: "shared", name: "example-plugin"))
        XCTAssertEqual(rows[3].toggle, ChangeRequest(route: "borrow", op: "unborrow", id: "commands:/a/commands"))
    }

    func testBorrowKeysAreInTheKeymapWithLabels() {
        let map = Keymap.merged(defaults: DefaultKeymap.file, user: nil)
        let expected: [(String, String, String?)] = [
            ("luca.plugins", "Space b", nil),
            ("lucaRegistry.take", "t", "luca-registry"),
            ("lucaRegistry.remove", "x", "luca-registry"),
            ("appProjects.remove", "x", "app-projects"),
            ("lucaRegistry.own", "o", "luca-registry"),
            ("lucaRegistry.origin", "O", "luca-registry"),
            ("lucaRegistry.plugins", "b", "luca-registry"),
            ("lucaHelper.take", "t", "luca-helper"),
            ("lucaPlugins.toggle", "t", "luca-plugins"),
            ("lucaPlugins.link", "l", "luca-plugins"),
            ("lucaPlugins.private", "p", "luca-plugins"),
            ("lucaPlugins.down", "j", "luca-plugins"),
            ("lucaPlugins.open", "o", "luca-plugins"),
            ("lucaPlugins.filter", "/", "luca-plugins"),
        ]
        for (action, spec, kind) in expected {
            let binding = map.binding(for: action)
            XCTAssertEqual(binding?.spec, spec, action)
            XCTAssertFalse(binding?.label.isEmpty ?? true, action)
            if let kind { XCTAssertEqual(binding?.kind, kind, action) }
        }
    }

    func testAPluginThatThrewCarriesItsErrorAndAShapeMismatchNamesTheField() throws {
        let plugin = #"{"name":"bad","path":"/p/bad","display":"~/p/bad","link":false,"target":"~/p/bad","isThisProject":false,"on":true,"source":".env","loaded":false,"error":"boom in attach","entryValue":"bad","adds":[],"addsText":""}"#
        XCTAssertEqual(try JSONDecoder().decode(WorkbenchPlugins.Plugin.self, from: Data(plugin.utf8)).error, "boom in attach")
        // An older host sends no `error`: it still decodes.
        let older = plugin.replacingOccurrences(of: #""error":"boom in attach","#, with: "")
        XCTAssertNil(try JSONDecoder().decode(WorkbenchPlugins.Plugin.self, from: Data(older.utf8)).error)
        // A host whose shape this build does not know names the missing field.
        let noName = plugin.replacingOccurrences(of: #""name":"bad","#, with: "")
        XCTAssertThrowsError(try WorkbenchClient.decode(WorkbenchPlugins.Plugin.self, "/plugins", from: Data(noName.utf8))) { error in
            let text = error.localizedDescription
            XCTAssertTrue(text.contains("/plugins has no `name`"), text)
            XCTAssertTrue(text.contains("Quit and reopen Luca Desktop"), text)
        }
    }

    func testAPluginsHelpersFilterByNameAndOpenAsTiles() {
        let adds = [
            WorkbenchPlugins.Adds(type: "features", names: ["gmail", "github", "briefings"]),
            WorkbenchPlugins.Adds(type: "commands", names: ["main", "doctor"]),
            WorkbenchPlugins.Adds(type: "endpoints", names: ["GET /health"]),
        ]
        XCTAssertEqual(PluginsContent.adds(adds, matching: ""), adds)
        XCTAssertEqual(PluginsContent.adds(adds, matching: " Git "), [WorkbenchPlugins.Adds(type: "features", names: ["github"])])
        XCTAssertEqual(PluginsContent.adds(adds, matching: "G"), [WorkbenchPlugins.Adds(type: "features", names: ["gmail", "github", "briefings"]), WorkbenchPlugins.Adds(type: "endpoints", names: ["GET /health"])])
        XCTAssertEqual(PluginsContent.adds(adds, matching: "zzz"), [])
        XCTAssertEqual(PluginsContent.address(project: "p", type: "features", name: "gmail")?.description, "luca://p/helper/features/gmail")
        XCTAssertEqual(PluginsContent.address(project: "p", type: "commands", name: "main")?.description, "luca://p/command/main")
        XCTAssertNil(PluginsContent.address(project: "p", type: "endpoints", name: "GET /health"))
        XCTAssertNil(PluginsContent.address(project: "p", type: "assistants", name: "chief"))
    }
}
