"""Private stdio adapter for sapwebguimcp 0.20.5 (MIT, Hochfrequenz)."""
import asyncio
import contextlib
import json
import logging
import sys
from dataclasses import replace
from urllib.parse import urlsplit

from playwright.async_api import async_playwright
from sapwebguimcp import lang
from sapwebguimcp.backend.webgui.backend import WebGuiBackend
from sapwebguimcp.models.quick_report_models import ScreenClassification
from sapwebguimcp.tools.quick_report_tools import classify_result_screen
# Isolated Python mode omits the script directory from sys.path.
from pathlib import Path
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from lookups import failure, fill_input, slg1, sm37, spro


class LocalWebGuiBackend(WebGuiBackend):
    async def _find_okcode_field(self, page=None):
        field = await super()._find_okcode_field(page)
        if field is not None:
            return field
        target = self._page if page is None else page
        field = target.locator("#ToolbarOkCode")
        if await field.count():
            # Some SAP themes hide both wrappers even on a wide viewport.
            # Reveal only this browser's control without saving SAP preferences.
            await field.evaluate("""node => {
                for (const id of ['ToolbarOkCode-r', 'ToolbarOkCode-tr']) {
                    const wrapper = document.getElementById(id);
                    if (wrapper?.style.display === 'none') wrapper.style.display = '';
                }
            }""")
            if await field.is_visible():
                return field
        return None


def origin(url):
    parts = urlsplit(url)
    return parts.scheme, parts.hostname, parts.port or 443


async def open_session(browser_api, data):
    flags = ["--no-proxy-server"]
    if data.get("pin"):
        flags.append("--ignore-certificate-errors-spki-list=" + data["pin"])
    browser = await browser_api.chromium.launch(channel="chrome", headless=True, args=flags)
    try:
        context = await browser.new_context(
            viewport={"width": 1400, "height": 950}, service_workers="block",
            accept_downloads=False,
        )
        allowed = origin(data["url"])

        async def guard(route):
            if origin(route.request.url) == allowed:
                await route.continue_()
            else:
                await route.abort()

        await context.route("**/*", guard)
        page = await context.new_page()
        page.set_default_timeout(9000)
        url = data["url"] + f'?sap-client={data["client"]}&sap-language={data["language"]}'
        await page.goto(url, wait_until="domcontentloaded", timeout=30000)
        if origin(page.url) != allowed:
            raise ValueError("SAP WebGUI login redirected outside the configured SAP origin")
        user = page.locator("input[name='sap-user']")
        password = page.locator("input[name='sap-password']")
        client = page.locator("input[name='sap-client']")
        await user.fill(data["username"])
        if await client.is_editable():
            await client.fill(data["client"])
        if await client.input_value() != data["client"]:
            raise ValueError("SAP WebGUI login client does not match the configured client")
        await password.fill(data["password"])
        await page.locator("#LOGON_BUTTON").click()
        try:
            await page.locator("#ToolbarOkCode").wait_for(state="attached", timeout=35000)
        except Exception:
            title = ""
            hint = ""
            with contextlib.suppress(Exception):
                title = (await page.title()).strip()
                err_loc = page.locator("[role='dialog']:visible, #LOGIN_ERROR_BLOCK:visible, .urMsgBarErr:visible, #sap-logon-error:visible, .sapUiErrTxt:visible")
                if await err_loc.count():
                    hint = " | ".join((await err_loc.all_inner_texts()))[:300].strip()
                elif await page.locator("input[name='sap-password']").count():
                    hint = "still on logon form"
            detail = f" ({title}: {hint})" if (title or hint) else ""
            raise ValueError(f"SAP WebGUI did not open Easy Access. Check login authorization or a logon dialog.{detail}") from None
        if origin(page.url) != allowed:
            raise ValueError("SAP WebGUI session origin changed")
        backend = LocalWebGuiBackend(page)
        backend.date_format = data.get("dateFormat")
        language = await backend._read_page_language() or data["language"]
        if language != data["language"]:
            raise ValueError(f"SAP WebGUI logged on in {language}; expected {data['language']}")
        return browser, page, backend
    except BaseException:
        await browser.close()
        raise


async def run_report(backend, t, args):
    result = await backend.enter_transaction(args["transaction"])
    if not result.success:
        return failure(result.error, execution="not_sent")
    await backend.wait_for_ready()
    fields = args["fields"]
    if fields:
        inputs = (await backend.get_form_fields()).fields
        for label, value in fields.items():
            candidates = [field for field in inputs if not field.readonly and field.id
                          and field.field_type.value == "text" and label in (field.label, field.id)]
            if len(candidates) != 1:
                return failure("Report field is missing or ambiguous: " + label, execution="not_sent",
                               matchingFieldIds=[field.id for field in candidates])
            selector = '[id=' + repr(candidates[0].id) + ']'
            if not await fill_input(backend._page.locator(selector), value):
                return failure("Could not verify selection field: " + label, execution="not_sent")
    await backend.wait_for_sap_ready()
    try:
        await backend.press_key("F8")
        await backend.wait_for_ready()
        kind, status = await classify_result_screen(backend, t)
        data = {"success": kind not in (ScreenClassification.ERROR, ScreenClassification.UNKNOWN),
                "execution": "sent", "screenType": kind.value,
                "status": status.model_dump(mode="json")}
        if kind == ScreenClassification.TABLE:
            table = await backend.read_table(max_rows=args["maxRows"])
            data["table"] = table.model_dump(mode="json")
            data["success"] = table.success
        elif kind == ScreenClassification.LIST:
            data["text"] = str(await backend.get_snapshot())[:12000]
        elif not data["success"]:
            data["error"] = status.message or "SAP did not return a recognized report result"
        return data
    except Exception:
        return failure("SAP did not confirm the report result. Check the ADT session before retrying.",
                       execution="unknown")


async def perform(page, backend, language, operation, args):
    if await page.locator("input[name='sap-password']").is_visible():
        return failure("SAP WebGUI session expired or SAP is displaying a dialog. Reopen the session.",
                       sessionExpired=True)
    t = lang.pack_for(language)
    if backend.date_format:
        t = replace(t, date_format=backend.date_format)
    with lang.use_language(language):
        if operation == "sm37":
            return await sm37(page, backend, t, args)
        if operation == "slg1":
            return await slg1(page, backend, t, args)
        if operation == "spro":
            return await spro(page, backend, t, args["query"])
        if operation == "report":
            return await run_report(backend, t, args)
    return failure("Unsupported SAP WebGUI operation")


async def main():
    session = None
    language = None
    async with async_playwright() as browser_api:
        try:
            while line := await asyncio.to_thread(sys.stdin.readline):
                try:
                    message = json.loads(line)
                    operation = message["operation"]
                    if operation == "login" and session is None:
                        try:
                            session = await open_session(browser_api, message)
                            language = message["language"]
                            response = {"success": True}
                        except ValueError as exc:
                            response = failure(str(exc))
                        except Exception as exc:
                            detail = "Check Chrome, the SAP certificate, and SAP WebGUI login."
                            if "ERR_CERT" in str(exc):
                                detail = "Chrome rejected the SAP certificate."
                            elif "LOGON_BUTTON" in str(exc) or "ToolbarOkCode" in str(exc):
                                detail = "SAP did not open Easy Access after login. Check login authorization or a logon dialog."
                            response = failure(f"SAP WebGUI login failed. {detail}")
                    elif session is not None:
                        _, page, backend = session
                        response = await perform(page, backend, language, operation, message["args"])
                        if await page.locator('[role="dialog"]:visible').count():
                            response["resetSession"] = True
                    else:
                        response = failure("No active WebGUI session")
                except Exception as exc:
                    response = failure(f"SAP WebGUI action failed ({type(exc).__name__}). Check the SAP selection screen and permissions.",
                                       resetSession=True)
                print(json.dumps(response, ensure_ascii=False), flush=True)
        finally:
            if session:
                with contextlib.suppress(Exception):
                    await session[2]._find_okcode_field()
                    await asyncio.wait_for(session[2]._end_sap_mode(session[1]), 2)
                await session[0].close()


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    asyncio.run(main())
