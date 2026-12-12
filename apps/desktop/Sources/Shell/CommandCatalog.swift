import Foundation

/// One verb of the `:` command line, as the typeahead lists it.
struct CommandVerb: Equatable {
    let name: String
    var aliases: [String] = []
    /// Usage after the verb: `<path>` is required, `[name]` is optional.
    var args: String = ""
    let summary: String
    /// Fixed words the argument can be, offered as completions.
    var choices: [String] = []

    var needsArgument: Bool { args.hasPrefix("<") }

    func answers(_ verb: String) -> Bool { name == verb || aliases.contains(verb) }
}

/// One row the command line offers. `line` is what Tab puts in the field.
struct CommandSuggestion: Equatable {
    enum Source: Equatable { case tile, global, action, argument }
    let line: String
    let title: String
    let detail: String
    let source: Source
    /// Enter on a bare partial verb: true runs it, false fills it and waits
    /// for the argument.
    var runsAlone: Bool = true
    var keys: String? = nil
}

/// What the `:` line knows: every global verb (`Shell.runCommand`) and each
/// tile kind's own (its `runCommand`). The tile's verbs win, as in dispatch.
/// Kept by hand: a verb added to a `runCommand` switch goes here too.
enum CommandCatalog {
    static let global: [CommandVerb] = [
        CommandVerb(name: "luca", args: "[command] [args]", summary: "run a luca command in a terminal beside this tile"),
        CommandVerb(name: "!", args: "<shell command>", summary: "run a shell command in a terminal beside this tile"),
        CommandVerb(name: "open-project", aliases: ["project"], args: "<path or host:path>", summary: "open a project folder"),
        CommandVerb(name: "projects", summary: "the projects tile"),
        CommandVerb(name: "file", aliases: ["f"], args: "[path]", summary: "open a file of the project"),
        CommandVerb(name: "edit", aliases: ["e"], args: "[path | keymap | settings]", summary: "edit a project file or the app's own"),
        CommandVerb(name: "page", args: "[path or URL]", summary: "a web page tile"),
        CommandVerb(name: "canvas", args: "[name]", summary: "an assistant's canvas"),
        CommandVerb(name: "chat", aliases: ["assistant"], args: "[assistant]", summary: "start a chat"),
        CommandVerb(name: "edit-assistant", args: "[name]", summary: "the assistant editor"),
        CommandVerb(name: "new-doc", args: "[Model] [title]", summary: "a new contentbase document"),
        CommandVerb(name: "new-client", args: "[openapi url]", summary: "a new client from an OpenAPI spec"),
        CommandVerb(name: "scaffold", args: "[type] [name]", summary: "luca scaffold a helper"),
        CommandVerb(name: "bootstrap", aliases: ["new-project"], args: "[path]", summary: "a new luca project"),
        CommandVerb(name: "terminal", aliases: ["term"], summary: "a shell in the project folder"),
        CommandVerb(name: "setup", summary: "luca setup in a terminal"),
        CommandVerb(name: "portfolio", summary: "chat with lucaPortfolio about all your projects"),
        CommandVerb(name: "recipes", aliases: ["recipe"], summary: "things to build step by step, and walkthroughs"),
        CommandVerb(name: "guide", aliases: ["tour"], args: "[id]", summary: "a scripted guide"),
        CommandVerb(name: "first-time-user", aliases: ["welcome"], summary: "the welcome: set up your AI, the docs, recipes"),
        CommandVerb(name: "open", aliases: ["o"], args: "<luca:// or app:// address>", summary: "open any tile by address"),
        CommandVerb(name: "capture", args: "[image | tile | video | screen | screen-video | stop | audio | mic]", summary: "a picture or movie of this tile and its group, or the whole screen; audio and mic turn sound in movies on or off", choices: ["image", "tile", "video", "screen", "screen-video", "stop", "audio", "mic"]),
        CommandVerb(name: "layout", args: "<save | load | edit> <name>", summary: "save, load or edit a layout", choices: ["save", "load", "edit", "list"]),
        CommandVerb(name: "mode", args: "[organized | free]", summary: "the workspace's mode", choices: ["organized", "free"]),
        CommandVerb(name: "ws", aliases: ["workspace"], args: "<1-9 | name | unname> [text]", summary: "go to a workspace, or name this one", choices: ["name", "unname"]),
        CommandVerb(name: "solo", summary: "this tile alone"),
        CommandVerb(name: "hide", summary: "hide this tile: it stays open, off the screen"),
        CommandVerb(name: "unhide", aliases: ["show"], summary: "show this workspace's hidden tiles again"),
        CommandVerb(name: "zoom", args: "[in | out | reset | percent]", summary: "text size of this canvas, page, document, source editor or chat", choices: ["in", "out", "reset"]),
        CommandVerb(name: "simple", args: "[on | off]", summary: "simple mode: one chat and its canvas, no keys to learn", choices: ["on", "off"]),
        CommandVerb(name: "blank", summary: "an empty slot"),
        CommandVerb(name: "q", aliases: ["close"], summary: "close this tile"),
        CommandVerb(name: "keys", summary: "the keys view"),
        CommandVerb(name: "learn-keys", aliases: ["tutorial"], summary: "learn the keys by pressing them: five minutes"),
        CommandVerb(name: "keymap", args: "[edit]", summary: "reload the keymap, or edit it", choices: ["edit"]),
        CommandVerb(name: "set", args: "<dark | light | system | vim | novim | nvim | nonvim>", summary: "color scheme or editor",
                    choices: ["dark", "light", "system", "vim", "novim", "nvim", "nonvim"]),
        CommandVerb(name: "theme", args: "[name]", summary: "pick a theme"),
    ]

    private static let fileVerbs: [CommandVerb] = [
        CommandVerb(name: "w", aliases: ["write"], summary: "save"),
        CommandVerb(name: "wq", aliases: ["x"], summary: "save and close"),
        CommandVerb(name: "e!", summary: "throw away edits, read the file again"),
        CommandVerb(name: "replace", args: "<old> => <new>", summary: "replace text in the buffer"),
    ]

    static let byKind: [String: [CommandVerb]] = [
        "app-projects": [
            CommandVerb(name: "remove", aliases: ["forget"], args: "[project]", summary: "take a project out of this list (asks about its folder; the first answer keeps it)"),
        ],
        "luca-file": fileVerbs,
        "luca-doc": fileVerbs,
        "luca-assistant": fileVerbs + [
            CommandVerb(name: "file", args: "<path>", summary: "open a file of this assistant"),
            CommandVerb(name: "new", args: "<path>", summary: "a new file in this assistant"),
            CommandVerb(name: "hook", args: "<name>", summary: "add a hook stub to hooks.ts"),
            CommandVerb(name: "use", args: "<feature> [tool,tool]", summary: "give it a feature's tools"),
            CommandVerb(name: "unuse", args: "<feature>", summary: "take a feature's tools away"),
        ],
        "luca-helper": fileVerbs + [
            CommandVerb(name: "take", args: "<project> [copy | borrow]", summary: "take this helper into another project"),
            CommandVerb(name: "eval", args: "<code>", summary: "run code in this helper's console"),
            CommandVerb(name: "example", args: "<id>", summary: "run one of its examples"),
        ],
        "luca-command": [
            CommandVerb(name: "arg", args: "<name> <value>", summary: "fill a field"),
            CommandVerb(name: "run", summary: "run the command"),
            CommandVerb(name: "stop", summary: "stop the run"),
        ],
        "luca-run": [
            CommandVerb(name: "stop", summary: "stop the run"),
        ],
        "luca-servers": [
            CommandVerb(name: "start", args: "<server> [options]", summary: "start a server"),
            CommandVerb(name: "stop", args: "[all]", summary: "stop the server in focus, or all"),
        ],
        "luca-clients": [
            CommandVerb(name: "new", args: "<client> [options]", summary: "make a client: a base URL, a port, name=value pairs or JSON"),
            CommandVerb(name: "remove", summary: "take the client in focus off the list"),
        ],
        "luca-new-client": [
            CommandVerb(name: "spec", args: "<url>", summary: "point at another OpenAPI spec"),
            CommandVerb(name: "pick", args: "<text>", summary: "pick every call with this text"),
            CommandVerb(name: "filter", args: "[text]", summary: "show only calls with this text"),
            CommandVerb(name: "name", args: "<name>", summary: "name the client"),
            CommandVerb(name: "base", args: "<url>", summary: "the API's base URL"),
            CommandVerb(name: "write", summary: "write the client to the project (asks first)"),
        ],
        "luca-client": [
            CommandVerb(name: "send", args: "[METHOD] <path> [json]", summary: "send a request through this client; with nothing the palette asks"),
            CommandVerb(name: "call", args: "[method] [args]", summary: "call a method of this client; with nothing the palette lists them"),
        ],
        "luca-chat-services": [
            CommandVerb(name: "start", args: "[assistants…] [default=<name>] [port=<n>] [token=<text>] [isolation=inline|process]", summary: "start a chat service; with no words the palette asks"),
            CommandVerb(name: "stop", args: "[port | key | all]", summary: "stop the chat service in focus, one by port or key, or all"),
            CommandVerb(name: "copy", args: "[ws]", summary: "copy the URL of the one in focus, or its WebSocket URL", choices: ["ws"]),
            CommandVerb(name: "sessions", args: "[port | key]", summary: "show or hide the live sessions of a chat service"),
            CommandVerb(name: "example", args: "[port | key]", summary: "open the example chat page a chat service serves"),
        ],
        "luca-plugins": [
            CommandVerb(name: "plugin", args: "<on | off> <name>", summary: "turn a plugin on or off", choices: ["on", "off"]),
            CommandVerb(name: "link-plugin", args: "<path> [name]", summary: "link a folder as a plugin"),
            CommandVerb(name: "filter", args: "[text]", summary: "show only names with this text"),
        ],
        "luca-docs": [
            CommandVerb(name: "new", aliases: ["new-doc"], args: "[Model] [title]", summary: "a new document"),
        ],
        "luca-tool": [
            CommandVerb(name: "action", args: "[id]", summary: "run one of this tool's actions"),
        ],
        "luca-endpoints": [
            CommandVerb(name: "request", args: "<METHOD> <path>", summary: "open a request tile"),
            CommandVerb(name: "serve", args: "<start | stop>", summary: "the luca serve child", choices: ["start", "stop"]),
            CommandVerb(name: "start", summary: "start luca serve"),
            CommandVerb(name: "stop", summary: "stop luca serve"),
        ],
        "luca-request": [
            CommandVerb(name: "arg", args: "<name> <value>", summary: "fill a field"),
            CommandVerb(name: "body", args: "<json>", summary: "the raw JSON body"),
            CommandVerb(name: "send", summary: "send the request"),
            CommandVerb(name: "serve", args: "<start | stop>", summary: "the luca serve child", choices: ["start", "stop"]),
            CommandVerb(name: "start", summary: "start luca serve"),
            CommandVerb(name: "stop", summary: "stop luca serve"),
        ],
        "luca-registry": [
            CommandVerb(name: "take", args: "<project> [copy | borrow]", summary: "take the card in focus into another project"),
            CommandVerb(name: "remove", summary: "remove the card in focus from this project (its own helpers only; shows the change first)"),
            CommandVerb(name: "only", args: "<own | borrowed | plugin | home | builtin | all>", summary: "show one origin",
                        choices: ["own", "borrowed", "plugin", "home", "builtin", "all"]),
        ],
        "luca-contentbase": [
            CommandVerb(name: "w", summary: "save the model"),
            CommandVerb(name: "model", args: "<Name>", summary: "go to a model"),
            CommandVerb(name: "new", args: "<Name>", summary: "a new model"),
            CommandVerb(name: "where", args: "<path> <op> [value]", summary: "add a filter row (eq, neq, gt, lt, contains, in, exists, regex)"),
            CommandVerb(name: "query", args: "[json]", summary: "set the whole query as JSON"),
        ],
        "luca-console": [
            CommandVerb(name: "eval", args: "<code>", summary: "run code"),
            CommandVerb(name: "doc", aliases: ["describe"], args: "<name>", summary: "docs for a name"),
            CommandVerb(name: "reset", summary: "forget this session's names"),
        ],
        "luca-chat": [
            CommandVerb(name: "say", args: "<message>", summary: "send a message"),
            CommandVerb(name: "stop", summary: "stop the reply"),
            CommandVerb(name: "answer", args: "[number | option | text]", summary: "answer the card that waits"),
            CommandVerb(name: "skip", summary: "skip the question that waits"),
            CommandVerb(name: "retry", summary: "run the last turn again"),
            CommandVerb(name: "rename", args: "<title>", summary: "name this chat"),
            CommandVerb(name: "clear", summary: "clear the transcript"),
            CommandVerb(name: "export", summary: "export as markdown"),
            CommandVerb(name: "model", args: "[provider] <name>", summary: "this chat's model"),
            CommandVerb(name: "effort", args: "<level | default>", summary: "reasoning effort"),
            CommandVerb(name: "box", args: "<lines | auto>", summary: "height of the message box, in every chat", choices: ["auto"]),
            CommandVerb(name: "attach", args: "[path | clear]", summary: "attach a file to the next message; no path opens the picker", choices: ["clear"]),
            CommandVerb(name: "voice", aliases: ["talk"], args: "[on | off]", summary: "talk to this chat and hear the reply", choices: ["on", "off"]),
            CommandVerb(name: "computer-use", aliases: ["computer"], args: "[on | off]", summary: "let this chat control this Mac through cua-driver", choices: ["on", "off"]),
        ],
    ]

    /// The focused tile's verbs first, then the global ones it does not shadow.
    static func verbs(kind: String?) -> [(verb: CommandVerb, source: CommandSuggestion.Source)] {
        let own = (kind ?? "").split(separator: "+").flatMap { byKind[String($0)] ?? [] }
        let taken = Set(own.flatMap { [$0.name] + $0.aliases })
        return own.map { ($0, .tile) } + global.filter { !taken.contains($0.name) }.map { ($0, .global) }
    }

    static func verb(_ word: String, kind: String?) -> CommandVerb? {
        verbs(kind: kind).first { $0.verb.answers(word) }?.verb
    }

    /// The line split as dispatch reads it. `!ls` is the verb `!` with `ls`.
    static func split(_ line: String) -> (verb: String, rest: String, hasSpace: Bool) {
        let trimmed = String(line.drop { $0 == " " })
        if trimmed.hasPrefix("!") {
            return ("!", String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces), true)
        }
        guard let space = trimmed.firstIndex(of: " ") else { return (trimmed, "", false) }
        return (String(trimmed[..<space]), String(trimmed[trimmed.index(after: space)...]).trimmingCharacters(in: .whitespaces), true)
    }

    /// What to list for `line`. `actions` are keymap bindings (`id`, label,
    /// keys); `arguments` the live names for a verb's argument (assistants,
    /// the project's luca commands), when the caller has them.
    static func suggestions(line: String, kind: String?, actions: [(id: String, label: String, keys: String?)] = [],
                            arguments: [String] = []) -> [CommandSuggestion] {
        let (word, rest, hasSpace) = split(line)
        let all = verbs(kind: kind)
        if hasSpace {
            // The verb is typed: its usage, then what the argument can be.
            guard let verb = all.first(where: { $0.verb.answers(word) }) else { return [] }
            let names = verb.verb.choices + arguments
            let typed = rest.lowercased()
            // The word being typed is the last one: `plugin on lu` completes `lu`.
            let words = rest.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
            let head = words.dropLast().joined(separator: " ")
            let last = (words.last ?? "").lowercased()
            let prefix = word == "!" ? "!" : word + " "
            let lead = prefix + (head.isEmpty ? "" : head + " ")
            var out = [usage(verb.verb, source: verb.source, line: line)]
            // Fixed choices fill the first word; live names (assistants, commands) too.
            let pool = head.isEmpty ? names : verb.verb.choices.isEmpty ? [] : arguments
            let matching = pool.filter { last.isEmpty || $0.lowercased().hasPrefix(last) }
            for name in uniq(matching) where name.lowercased() != typed {
                out.append(CommandSuggestion(line: lead + name + (word == "luca" ? " " : ""), title: lead + name, detail: "",
                                             source: .argument))
            }
            return out
        }
        let q = word.lowercased()
        var out: [CommandSuggestion] = []
        // Prefix matches on a name or alias first, then anything containing it.
        let ranked = all.filter { q.isEmpty || matches($0.verb, q, prefix: true) }
            + (q.isEmpty ? [] : all.filter { !matches($0.verb, q, prefix: true) && (matches($0.verb, q, prefix: false) || $0.verb.summary.lowercased().contains(q)) })
        for item in ranked { out.append(usage(item.verb, source: item.source, line: nil)) }
        if q.count >= 2 {
            for action in actions where action.id.lowercased().hasPrefix(q) || action.label.lowercased().contains(q) {
                out.append(CommandSuggestion(line: action.id, title: action.id, detail: action.label, source: .action, keys: action.keys))
            }
        }
        return out
    }

    private static func matches(_ verb: CommandVerb, _ q: String, prefix: Bool) -> Bool {
        ([verb.name] + verb.aliases).contains { prefix ? $0.hasPrefix(q) : $0.contains(q) }
    }

    private static func usage(_ verb: CommandVerb, source: CommandSuggestion.Source, line: String?) -> CommandSuggestion {
        let names = ([verb.name] + verb.aliases).joined(separator: " | ")
        let title = verb.args.isEmpty ? names : names + " " + verb.args
        let detail = source == .tile ? "this tile · " + verb.summary : verb.summary
        let fill = verb.name == "!" ? "!" : verb.args.isEmpty ? verb.name : verb.name + " "
        return CommandSuggestion(line: line ?? fill, title: title, detail: detail, source: source,
                                 runsAlone: !verb.needsArgument)
    }

    private static func uniq(_ items: [String]) -> [String] {
        var seen = Set<String>()
        return items.filter { seen.insert($0).inserted }
    }
}
