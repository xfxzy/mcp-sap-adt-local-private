// Runs inside SAP GUI for Java's script editor. request and outputFile are supplied by the MCP.
(function () {
    var action = request.action;
    var utils = application.getUtils();

    function asText(value) {
        return value == null ? "" : String(value);
    }

    function matchingSessions() {
        var matches = [];
        var connections = application.getConnections();
        for (var i = 0; i < connections.getLength(); i++) {
            var sessions;
            try {
                sessions = connections.elementAt(i).getSessions();
            } catch (error) {
                continue;
            }
            if (!sessions) continue;
            for (var j = 0; j < sessions.getLength(); j++) {
                try {
                    var session = sessions.elementAt(j);
                    var info = session.getInfo();
                    if (asText(info.getSystemName()).toUpperCase() !== request.sid ||
                        asText(info.getClient()) !== request.client ||
                        asText(info.getUser()).toUpperCase() !== request.user) continue;
                    matches.push({
                        session: session,
                        sessionId: asText(session.getId()),
                        transaction: asText(info.getTransaction()),
                        program: asText(info.getProgram()),
                        screen: asText(info.getScreenNumber())
                    });
                } catch (error) {
                    // The session may have closed or be unavailable to scripting.
                }
            }
        }
        return matches;
    }

    function publicSession(match) {
        return { sessionId: match.sessionId, transaction: match.transaction, program: match.program, screen: match.screen };
    }

    function inspect(control, sessionId, depth, remaining) {
        remaining.count--;
        var id = asText(control.getId());
        var prefix = sessionId + "/";
        var result = { id: id.indexOf(prefix) === 0 ? id.slice(prefix.length) : id, type: asText(control.getType()) };
        if (/^(GuiButton|GuiLabel|GuiTab|GuiStatusBar|GuiMainWindow|GuiModalWindow)$/.test(result.type) &&
            typeof control.getText === "function") {
            result.text = asText(control.getText()).slice(0, 200);
        }
        if (typeof control.getToolbarButtonCount === "function") {
            result.toolbarButtons = [];
            var buttonCount = Math.min(control.getToolbarButtonCount(), 50);
            for (var button = 0; button < buttonCount; button++) {
                var buttonId = asText(control.getToolbarButtonId(button));
                if (buttonId) result.toolbarButtons.push({
                    id: buttonId,
                    text: asText(control.getToolbarButtonText(button)).slice(0, 200),
                    tooltip: asText(control.getToolbarButtonTooltip(button)).slice(0, 200)
                });
            }
        }
        if (depth > 0 && typeof control.getChildren === "function") {
            var children = control.getChildren();
            result.children = [];
            for (var i = 0; i < children.getLength() && remaining.count > 0; i++) {
                result.children.push(inspect(children.elementAt(i), sessionId, depth - 1, remaining));
            }
        }
        return result;
    }

    function run() {
        if (Date.now() >= request.expiresAt) throw new Error("SAP GUI request expired.");
        var matches = matchingSessions();
        if (action.kind === "sessions") return { ok: true, sessions: matches.map(publicSession) };
        if (action.sessionId) matches = matches.filter(function (match) { return match.sessionId === action.sessionId; });
        if (matches.length !== 1) {
            throw new Error(matches.length ? "More than one SAP GUI session matches. Supply sessionId." : "No scriptable SAP GUI session matches the configured SAP system, client and login user.");
        }
        var match = matches[0];
        var session = match.session;
        var result = publicSession(match);
        result.ok = true;

        if (action.transaction && action.kind !== "start" &&
            match.transaction.toUpperCase() !== action.transaction) {
            throw new Error("The current SAP GUI transaction differs from the expected transaction.");
        }

        var control = action.controlId ? session.findById(action.controlId) : null;
        if (Date.now() >= request.expiresAt) throw new Error("SAP GUI request expired.");
        switch (action.kind) {
        case "inspect":
            var limit = { count: 120 };
            result.control = inspect(control || session.getActiveWindow(), match.sessionId, action.depth, limit);
            result.limitReached = limit.count === 0;
            break;
        case "read":
            if (/password|passwd|passcode/i.test(asText(control.getType()))) throw new Error("Password fields are unavailable.");
            result.control = { id: action.controlId, type: asText(control.getType()), text: asText(control.getText()).slice(0, 4096) };
            break;
        case "grid":
            var count = Number(control.getRowCount());
            var columns = action.columns;
            result.totalRows = count;
            result.columns = columns;
            result.rows = [];
            for (var row = action.offset; row < Math.min(count, action.offset + action.maxRows); row++) {
                if (Date.now() >= request.expiresAt) throw new Error("SAP GUI request expired.");
                result.rows.push(columns.map(function (column) { return asText(control.getCellValue(row, column)).slice(0, 1024); }));
            }
            break;
        default:
            if (session.getInfo().isScriptingModeReadOnly()) throw new Error("SAP GUI scripting for this session is read-only.");
            if (action.kind === "start") session.startTransaction(action.transaction);
            else if (action.kind === "setText") control.setText(action.text);
            else if (action.kind === "press") control.press();
            else if (action.kind === "pressToolbar") control.pressToolbarButton(action.button);
            else if (action.kind === "sendKey") control.sendVKey(action.key);
            else if (action.kind === "close") {
                var connection = session.getParent();
                connection.closeSession(match.sessionId);
                result.closed = !matchingSessions().some(function (entry) { return entry.sessionId === match.sessionId; });
            } else throw new Error("Unsupported desktop SAP GUI action.");
            result.completed = true;
        }
        return result;
    }

    var payload;
    try {
        payload = run();
    } catch (error) {
        payload = { ok: false, error: asText(error).slice(0, 500) };
    }
    var handle = utils.openFile(outputFile);
    try {
        utils.writeLine(handle, JSON.stringify(payload));
    } finally {
        utils.closeFile(handle);
    }
}());
