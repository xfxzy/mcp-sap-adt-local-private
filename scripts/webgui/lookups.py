"""Read-only SAP transaction workflows, using sapwebguimcp's browser primitives."""
import asyncio
import re
from datetime import date

from sapwebguimcp.backend.webgui.parsers.sm37_parser import (
    normalize_job_status, parse_sm37_job_list, parse_sm37_job_log,
)
from sapwebguimcp.backend.webgui.parsers.slg1_parser import is_slg1_no_results
from sapwebguimcp.tools.spro_tools import _click_sap_ref_img, _open_search_dialog


def failure(message, **fields):
    return {"success": False, "error": message, **fields}


async def fill_input(field, value):
    if await field.count() != 1 or not await field.is_editable():
        return False
    await field.click()
    await field.select_text()
    if value:
        await field.press_sequentially(value)
    else:
        await field.press("Backspace")
    await field.press("Tab")
    return (await field.input_value()).strip() == value


async def fill_named(page, labels, value):
    for label in labels:
        exact = page.locator("input[title=" + repr(label) + "]:visible")
        if await exact.count() == 1:
            return await fill_input(exact, value)
        name = re.compile(r"^" + re.escape(label).replace("/", r"\/") + r"(?:\s|$)", re.I)
        field = page.get_by_role("combobox", name=name).or_(page.get_by_role("textbox", name=name))
        field = field.and_(page.locator("input:visible"))
        if await fill_input(field, value):
            return True
    return False


async def read_grid(scope, expected, limit):
    """Read the mounted SAP grid rows, selecting the grid by its actual columns."""
    return await scope.locator('table[ct="STCS"]:visible').evaluate_all("""(tables, args) => {
        const normalize = value => value.trim().toLowerCase();
        for (const table of tables) {
            const prefix = 'grid#' + table.id + '#';
            const headers = [];
            for (let col = 0; ; col++) {
                const header = document.getElementById(prefix + '0,' + col);
                if (!header) break;
                headers.push(header.textContent.trim());
            }
            const bracket = headers.length === 0;
            if (bracket) {
                for (const header of table.querySelectorAll('[role="columnheader"]')) {
                    if (!header.querySelector('[role="columnheader"]')) headers.push(header.textContent.trim());
                }
            }
            if (!args.expected.some(label => headers.some(h => normalize(h) === normalize(label)))) continue;
            const ids = new Set();
            const bracketPrefix = table.id + '[';
            for (const el of table.querySelectorAll('[id]')) {
                const starts = bracket ? bracketPrefix : prefix;
                if (!el.id.startsWith(starts)) continue;
                const coords = el.id.slice(starts.length).match(/^(\\d+),\\d+\\]?$/);
                if (coords && coords[1] !== '0') ids.add(Number(coords[1]));
            }
            const rows = [];
            for (const index of [...ids].sort((a, b) => a - b)) {
                const data = {};
                headers.forEach((header, col) => {
                    if (!header) return;
                    const id = bracket ? bracketPrefix + index + ',' + col + ']' : prefix + index + ',' + col;
                    const el = document.getElementById(id);
                    data[header] = (document.getElementById(id + '#if')?.textContent?.trim()
                        || el?.querySelector('input')?.value?.trim()
                        || el?.textContent?.trim() || '');
                });
                if (Object.values(data).some(Boolean)) rows.push({index, data});
            }
            const reportedTotal = Number(table.getAttribute('aria-rowcount'));
            return {id: table.id, headers, rows: rows.slice(0, args.limit),
                visibleOnly: true, capped: rows.length > args.limit || reportedTotal > rows.length};
        }
        return null;
    }""", {"expected": list(expected), "limit": limit})


def cell(row, labels):
    for key, value in row["data"].items():
        if key.casefold() in {label.casefold() for label in labels}:
            return value
    return ""


async def execute(backend):
    response = await backend.press_key("F8")
    await backend.wait_for_ready()
    status = await backend.get_status_bar()
    if not response.success or status.type in ("E", "A", "W", "error", "warning"):
        return failure(status.message or "SAP did not accept the selection")
    return None


async def sm37(page, backend, t, args):
    navigation = await backend.enter_transaction("SM37")
    if not navigation.success:
        return failure("SAP did not open " + navigation.tcode, status=(await backend.get_status_bar()).message,
                       resetSession=True)
    await backend.wait_for_ready()
    fields = [(t.sm37.job_name, args["jobName"], "jobName"), (t.sm37.user_name, args["user"].upper(), "user")]
    for key, labels in (("fromDate", t.sm37.from_date), ("toDate", t.sm37.to_date)):
        if args.get(key):
            fields.append((labels, date.fromisoformat(args[key]).strftime(t.date_format), key))
    for labels, value, key in fields:
        if not await fill_named(page, labels, value):
            return failure(f"SM37 could not verify filter {key}")
    statuses = args.get("status")
    for status, labels in (t.sm37.status.items() if statuses else []):
        checkboxes = page.get_by_role("checkbox", name=re.compile(
            r"^(?:" + "|".join(re.escape(label) for label in labels) + r")$", re.I))
        if await checkboxes.count() != 1:
            return failure(f"SM37 could not verify the {status.value} checkbox")
        wanted = not statuses or status.value in statuses
        if await checkboxes.is_checked() != wanted:
            await checkboxes.click()
        if await checkboxes.is_checked() != wanted:
            return failure(f"SM37 could not set the {status.value} checkbox")
    error = await execute(backend)
    if error:
        return error
    status = await backend.get_status_bar()
    grid = await read_grid(page, t.sm37.job_name, 51)
    jobs = []
    if not t.sm37.no_jobs.contains(status.message):
        if grid:
            for row in grid["rows"]:
                name = cell(row, t.sm37.job_name)
                if name:
                    jobs.append({
                        "job_name": name,
                        "user": cell(row, (*t.sm37.user_name, "Job CreatedBy", "Ersteller", "Job-Ersteller")),
                        "status": normalize_job_status(cell(row, ("Status", "Stato")), t),
                        "start_time": " ".join(filter(None, (
                            cell(row, ("Start date", "Startdatum", "Data inizio")),
                            cell(row, ("Start Time", "Startzeit", "Ora di inizio")),
                        ))),
                        "duration": cell(row, ("Duration(sec.)", "Dauer (Sek.)", "Dauer(Sek.)")),
                        "mandant": cell(row, ("Client", "Mandant", "Mandante")),
                    })
        else:
            jobs = [job.model_dump(mode="json") for job in parse_sm37_job_list(await backend.get_snapshot(), t)]
        if not jobs:
            return failure("SM37 did not show a recognized job list", status=status.message)
    result = {"success": True, "jobs": jobs[:50], "job_count": min(len(jobs), 50),
              "visible_rows_only": bool(grid), "jobs_truncated": len(jobs) > 50 or bool(grid and grid["capped"]),
              "filters_applied": {k: v for k, v in args.items() if v is not None and k != "includeLog"},
              "job_log": None}
    if args["includeLog"] and len(jobs) == 1 and not result["jobs_truncated"]:
        if grid:
            job_row = next(row for row in grid["rows"] if cell(row, t.sm37.job_name))
            row_id = f'grid#{grid["id"]}#{job_row["index"]},0'
            row_header = page.locator(f'[id={row_id!r}]')
            checkbox = row_header.locator('[aria-checked]')
            await row_header.click()
            if await checkbox.count() == 1 and await checkbox.get_attribute("aria-checked") != "true":
                await row_header.press("Space")
        elif not grid:
            checks = page.get_by_role("checkbox")
            if await checks.count() == 1:
                await checks.click()
        button = page.get_by_role("button", name=re.compile(t.sm37.job_log_button.alt, re.I))
        if await button.count() != 1:
            return {**result, "job_log_error": "SM37 job log button was unavailable"}
        await button.click()
        await backend.wait_for_ready()
        dialog = page.locator('[role="dialog"]:visible')
        if await dialog.count() == 1:
            dialog_text = (await dialog.inner_text()).strip()
            log_grid = await read_grid(dialog, ("Message text", "Message", "Meldungstext"), 50)
            if log_grid and log_grid["rows"]:
                return {**result, "job_log": {"job_name": jobs[0]["job_name"],
                    "log_lines": [" ".join(row["data"].values()).strip() for row in log_grid["rows"]]}}
            return {**result, "job_log_error": dialog_text[:400] or "SAP did not show readable job messages"}
        heading = " ".join(await page.get_by_role("heading").all_text_contents())
        if not (t.sm37.job_log_heading.contains(heading) or t.sm37.job_log_title_ecc.contains(heading)):
            return {**result, "job_log_error": (await backend.get_status_bar()).message or "SAP did not open the job log"}
        log_grid = await read_grid(page, ("Message text", "Message", "Meldungstext", "Testo messaggio"), 50)
        if log_grid:
            lines = [" ".join(row["data"].values()).strip() for row in log_grid["rows"]]
        else:
            region = page.get_by_role("main")
            snapshot = await region.aria_snapshot() if await region.count() == 1 else await backend.get_snapshot()
            lines = parse_sm37_job_log(snapshot, jobs[0]["job_name"], t).log_lines[:50]
        if lines:
            result["job_log"] = {"job_name": jobs[0]["job_name"], "log_lines": lines}
        else:
            result["job_log_error"] = "SAP opened the job log but returned no readable messages"
    return result


async def read_log_tree(page, t):
    return await page.locator('[id^="tree#"][role="gridcell"]:visible').evaluate_all("""(cells, titles) => {
        const first = cells.find(cell => /^tree#.+#1#1$/.test(cell.id));
        if (!first) return null;
        const prefix = first.id.split('#').slice(0, 2).join('#');
        const indexes = new Set(cells.filter(cell => cell.id.startsWith(prefix + '#'))
            .map(cell => cell.id.split('#')[2]));
        const rows = [];
        for (const index of [...indexes].slice(0, 50)) {
            const values = Array.from({length: 9}, (_, i) =>
                document.getElementById(prefix + '#' + index + '#' + (i + 1))?.innerText?.trim() || '');
            if (!/^\\d{20}$/.test(values[8])) continue;
            rows.push({index, data: Object.fromEntries(titles.map((title, i) => [title, values[i]]))});
        }
        return {id: prefix, rows, capped: indexes.size > 50, tree: true};
    }""", ["Date/Time/User", "Number", "External ID", "Object Text", "Subobject Text",
           "Transaction Code", "Program", "Mode", next(iter(t.slg1.log_number))])


async def slg1(page, backend, t, args):
    navigation = await backend.enter_transaction("SLG1")
    if not navigation.success:
        return failure("SAP did not open " + navigation.tcode, status=(await backend.get_status_bar()).message,
                       resetSession=True)
    await backend.wait_for_ready()
    for key, labels in (("object", t.slg1.log_object), ("subobject", t.slg1.log_subobject),
                        ("externalId", t.slg1.external_id), ("fromDate", t.slg1.from_datetime),
                        ("toDate", t.slg1.to_datetime)):
        if key not in args:
            continue
        value = args[key]
        if key.endswith("Date"):
            value = date.fromisoformat(value).strftime(t.date_format)
        if not await fill_named(page, labels, value):
            return failure(f"SLG1 could not verify filter {key}")
    error = await execute(backend)
    if error:
        return error
    snapshot = await backend.get_snapshot()
    result = {"success": True, "logs": [], "log_count": 0, "filters_applied": args}
    if is_slg1_no_results(snapshot, t):
        return result
    grid = await read_grid(page, t.slg1.log_number, 50)
    heading = await page.get_by_role("heading").first.text_content()
    if not grid and t.slg1.log_list_screen.contains(heading):
        grid = await read_log_tree(page, t)
    if not grid:
        return failure("SLG1 did not show a recognized log list")
    for row in grid["rows"]:
        log_number = cell(row, t.slg1.log_number)
        if log_number:
            result["logs"].append({"log_number": log_number, "columns": row["data"]})
    if not result["logs"]:
        return failure("SLG1 displayed a log list but returned no readable log numbers")
    result.update(log_count=len(result["logs"]), visible_rows_only=True, logs_truncated=grid["capped"])
    requested_log = args.get("logNumber")
    if requested_log:
        matching = next((row for row in grid["rows"] if cell(row, t.slg1.log_number) == requested_log), None)
        if not matching:
            return {**result, "message_error": "The requested log number is not in the returned rows"}
        target = (f'{grid["id"]}#{matching["index"]}#1' if grid.get("tree")
                  else f'grid#{grid["id"]}#{matching["index"]},0')
        selected = page.locator(f'[id={target!r}]')
        tree_item = selected.locator('[id$="#i"]:visible')
        if await tree_item.count() == 1:
            selected = tree_item
        await selected.dblclick()
        await backend.wait_for_ready()
        messages = await read_grid(page, ("Message text", "Meldungstext", "Testo messaggio"), 50)
        if messages and messages["rows"]:
            result["messages"] = [row["data"] for row in messages["rows"]]
        else:
            result["message_error"] = "SAP did not show readable details for that log"
    return result


async def spro(page, backend, t, query):
    navigation = await backend.enter_transaction("SPRO")
    if not navigation.success:
        return failure("SAP did not open " + navigation.tcode, status=(await backend.get_status_bar()).message,
                       resetSession=True)
    await backend.wait_for_ready()
    img_error = await _click_sap_ref_img(backend, t)
    if img_error:
        return failure(img_error)
    dialog_error = await _open_search_dialog(backend, t)
    if dialog_error:
        return failure(dialog_error)
    dialog = page.locator('[role="dialog"]:visible')
    field = dialog.locator('input[type="text"]:visible')
    await field.wait_for(state="visible", timeout=5000)
    await field.click()
    await field.select_text()
    await field.press_sequentially(query)
    if (await field.input_value()).strip() != query:
        return failure("SPRO did not accept the search term")
    await dialog.locator('[id$="::btn[0]"]:visible').click()
    for _ in range(30):
        await asyncio.sleep(1)
        status = await backend.get_status_bar()
        if status.type in ("E", "A", "W", "error", "warning"):
            return failure(status.message or "SAP did not accept the IMG search")
        if await dialog.count() != 1:
            continue
        heading = " ".join(await dialog.get_by_role("heading").all_text_contents())
        if not t.spro.results_dialog.contains(heading):
            continue
        grid = await read_grid(dialog, t.spro.column_hits, 50)
        if not grid:
            return failure("SPRO displayed a hit list with an unrecognized layout")
        items = []
        for row in grid["rows"]:
            activity = cell(row, t.spro.column_hits)
            if activity:
                items.append({"activity_name": activity, "parent_node": cell(row, t.spro.column_parent),
                              "area": cell(row, t.spro.column_area)})
        close = dialog.locator('[id$="-close"]:visible')
        if await close.count() == 1:
            await close.click()
            await backend.wait_for_ready()
        return {"success": True, "query": query, "activities": items, "activity_count": len(items),
                "visible_rows_only": True, "activities_truncated": grid["capped"]}
    return failure("SPRO did not return a confirmed hit list")
