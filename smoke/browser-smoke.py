"""DSH rc.5 browser smoke; runner owns the disposable Host and fixture lifecycle."""
import json
import os
from pathlib import Path
import re
import sys
import time
from urllib.parse import parse_qs, urljoin, urlsplit

from playwright.sync_api import TimeoutError as PlaywrightTimeoutError, expect, sync_playwright


BASE = '/api/memex/'
PROMPT = '今天烤了蓝莓松饼。还换了书桌灯泡。'
REPLY = '收到，蓝莓松饼。'
TIMEOUT = 30_000
PROVIDER, MODEL = 'memex-smoke', 'synthetic'


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def folder(env):
    path = Path(os.environ[env])
    require(path.is_absolute() and path.is_dir(), f'{env} must be an existing absolute directory')
    return path.resolve(strict=True)


def same_path(left, right):
    """比较两个路径是否指向同一位置：忽略分隔符、大小写与符号链接差异。"""
    try:
        return os.path.normcase(os.path.realpath(str(left))) == os.path.normcase(os.path.realpath(str(right)))
    except (OSError, ValueError):
        return False


def within(path, root):
    path = path.resolve(strict=True)
    require(path != root and path.is_relative_to(root), 'evidence path escaped fixture boundary')
    return path


def journal(root):
    records = []
    for file in sorted((root / 'journal').glob('????-??-??.jsonl')):
        for line in within(file, root).read_text(encoding='utf-8-sig').splitlines():
            if line.strip():
                records.append(json.loads(line))
    return records


def matches_response(response, name, method='GET'):
    return urlsplit(response.url).path == BASE + name and response.request.method == method


def body(response):
    require(response.status == 200, f'unexpected HTTP {response.status} at {urlsplit(response.url).path}')
    data = response.json()
    require(data.get('ok') is True, 'Memex API did not report success')
    return data


def action(page, name, button, method='GET'):
    with page.expect_response(lambda r: matches_response(r, name, method), timeout=TIMEOUT) as pending:
        button.click()
    return body(pending.value)


def dismiss_preview(page):
    """把「预览版说明」收掉；它有时在动画/延迟后再次出现，所以要能反复调。"""
    preview = page.get_by_role('dialog', name='预览版说明', exact=True)
    for _ in range(3):
        try:
            if not preview.count() or not preview.first.is_visible():
                return True
            button = preview.get_by_role('button', name=re.compile(r'^(Continue|继续)$'))
            if not button.count():
                return False
            button.first.click()
            page.wait_for_timeout(400)
        except Exception:
            page.wait_for_timeout(300)
    try:
        return not preview.first.is_visible()
    except Exception:
        return True


def settings(page, stage):
    stage[0] = 'dismiss the preview notice if present'
    dismiss_preview(page)
    stage[0] = 'find sidebar account menu'
    account = page.get_by_role('button', name=re.compile(r'^(Account menu|账号菜单)$'), include_hidden=True)
    sidebar = page.get_by_role('button', name=re.compile(r'^(Open sidebar|打开侧边栏)$'))
    expect(account.or_(sidebar).first).to_be_attached()
    if not account.is_visible() and sidebar.is_visible():
        sidebar.click()
    stage[0] = 'open settings dialog'
    menu = page.get_by_role('menuitem', name=re.compile(r'^(Settings|设置)$'))
    section = page.get_by_role('button', name='记忆库', exact=True)
    dialog = page.get_by_role('dialog').filter(has=section)
    for attempt in range(3):
        if dialog.is_visible():
            break
        dismiss_preview(page)
        try:
            if not menu.is_visible():
                account.click(timeout=3500)
            menu.click(timeout=3500)
            expect(dialog).to_be_visible(timeout=4000)
            break
        except (AssertionError, PlaywrightTimeoutError):
            if attempt == 2:
                raise
    stage[0] = 'mount Memex settings section'
    with page.expect_response(lambda r: matches_response(r, 'status'), timeout=8000) as pending:
        dialog.get_by_role('button', name='记忆库', exact=True).click(timeout=8000)
    panel = dialog.locator('[data-memex-settings]')
    expect(panel.get_by_role('heading', name='记忆库', exact=True)).to_be_visible()
    return dialog, panel, body(pending.value)


def installed_browser(chromium):
    for channel in ('chrome', 'msedge'):
        try:
            return chromium.launch(channel=channel, headless=True)
        except Exception:
            continue
    raise RuntimeError('locally installed Chrome and Edge could not launch headless')


def run(playwright, launch, origin, root, data_dir, stage, phase):
    stage[0] = 'unauthenticated status'
    probe = playwright.request.new_context(base_url=origin, timeout=TIMEOUT)
    try:
        response = probe.get(BASE + 'status', max_redirects=0)
        require(response.status == 401, f'credential-free status returned {response.status}, expected 401')
    finally:
        probe.dispose()

    stage[0] = 'isolated browser launch/token exchange'
    browser = installed_browser(playwright.chromium)
    page = None
    observed = []
    try:
        context = browser.new_context(locale='zh-CN', viewport={'width': 1440, 'height': 960}, service_workers='block')
        # Do not allow the ephemeral Web UI to contact external HTTP origins.
        context.route('**/*', lambda route: route.continue_() if route.request.url.startswith(origin + '/') else route.abort())
        page = context.new_page()
        def observe(response):
            address = urlsplit(response.url)
            if response.url.startswith(origin + '/') and (response.status >= 400 or 'memex' in address.path):
                observed.append([response.status, address.path])
        page.on('response', observe)
        page.on('pageerror', lambda error: observed.append(['pageerror', re.sub(r'https?://\S+', '[URL]', str(error))[:250]]))
        page.set_default_timeout(TIMEOUT)
        stage[0] = 'isolated browser navigation'
        navigation = page.goto(launch, wait_until='commit')
        require(navigation is not None and navigation.ok, 'isolated navigation did not return success')
        stage[0] = 'isolated token exchange'
        # Long-lived application connections may prevent a network-idle event.
        page.wait_for_url(lambda url: url.startswith(origin + '/') and 'token' not in parse_qs(urlsplit(url).query), wait_until='commit')
        require(page.url.startswith(origin + '/') and 'token' not in parse_qs(urlsplit(page.url).query),
                'root exchange did not redirect to a token-free URL')

        stage[0] = 'dismiss the fresh-profile preview notice'
        preview = page.get_by_role('dialog', name='预览版说明', exact=True)
        account = page.get_by_role('button', name='账号菜单', exact=True)
        expect(preview.or_(account).first).to_be_visible(timeout=TIMEOUT)
        if preview.is_visible():
            preview.get_by_role('button', name='继续', exact=True).click()
            expect(preview).to_be_hidden(timeout=TIMEOUT)

        stage[0] = 'verify authenticated fixture before modifying it'
        disk_status = body(context.request.get(origin + BASE + 'status'))
        require('root' not in disk_status and 'dataDir' not in disk_status, 'GET status exposed local paths')
        disk_settings = json.loads(within(data_dir / 'settings-v2.json', data_dir).read_text(encoding='utf-8'))
        require(same_path(disk_settings.get('root'), root), 'Host did not bind to the approved fixture')
        dialog, panel, status = settings(page, stage)
        stage[0] = 'verify exact fixture identity and settings'
        require('root' not in status and 'dataDir' not in status, 'UI status exposed local paths')
        capture = panel.get_by_role('checkbox', name='保存新对话的文字流水')
        organize = panel.get_by_role('checkbox', name='自动逐件整理')
        decay = panel.get_by_role('checkbox', name='每天生成衰减预览')
        provider = panel.get_by_role('combobox', name='提供商', exact=True)
        model = panel.get_by_role('combobox', name='模型', exact=True)
        config = status['settings']
        if phase == 'restart':
            stage[0] = 'verify settings and results after host restart'
            require(config['captureEnabled'] is True and config['organizeEnabled'] is True and config['autoDecay'] is False,
                    'expected enabled capture and organization, and disabled decay preview after restart')
            require((config['memoryProvider'], config['memoryModel']) == (PROVIDER, MODEL), 'saved synthetic route was lost')
            restarted = json.loads(within(data_dir / 'settings-v2.json', data_dir).read_text(encoding='utf-8'))['settings']
            require(restarted['organizeEpoch'] and restarted['organizeFromTs'] is not None, 'saved organization consent was lost')
            require(status['journalRecords'] == 2 and status['episodeCount'] == 2 and len(journal(root)) == 2,
                    'restart lost or duplicated fixture records')
            expect(capture).to_be_checked()
            expect(organize).to_be_checked()
            expect(decay).not_to_be_checked()
            expect(provider).to_have_value(PROVIDER)
            expect(model).to_have_value(MODEL)
            print('PASS: fresh Host process restored the saved Settings, journal and two episodes')
            return

        require(status['nodeCount'] == 3 and status['journalRecords'] == 1 and status['episodeCount'] == 0,
                'expected two fixture nodes, one historical journal record, and zero episodes')
        require(len(journal(root)) == 1, 'fixture disk did not contain exactly one historical record')
        require(all(config[key] is False for key in ('captureEnabled', 'organizeEnabled', 'autoDecay')),
                'capture, organization and decay preview must start disabled')
        require((config['memoryProvider'], config['memoryModel']) == ('', ''), 'expected the fresh settings to contain no route')
        for control in (capture, organize, decay):
            expect(control).not_to_be_checked()
        expect(panel.get_by_role('button', name='立即整理', exact=True)).to_be_disabled()

        stage[0] = 'enable capture and organization through the Settings page'
        capture.check()
        organize.check()
        expect(model).to_be_disabled()
        provider.select_option(PROVIDER)
        expect(panel.get_by_role('button', name='保存设置', exact=True)).to_be_disabled()
        model.select_option(MODEL)
        expect(panel.get_by_role('button', name='保存设置', exact=True)).to_be_disabled()
        panel.get_by_role('checkbox', name='我已核对采集/整理外发范围').check()
        expect(panel.get_by_role('button', name='保存设置', exact=True)).to_be_enabled()
        saved = action(page, 'settings', panel.get_by_role('button', name='保存设置', exact=True), 'POST')['settings']
        expect(panel.get_by_role('status').get_by_text('记忆库设置已保存。', exact=True)).to_be_visible()
        require(saved['captureEnabled'] is True and saved['organizeEnabled'] is True and saved['autoDecay'] is False,
                'saved flags did not match the Settings submission')
        require((saved['memoryProvider'], saved['memoryModel']) == (PROVIDER, MODEL), 'saved route did not match the synthetic model')
        settings_file = within(data_dir / 'settings-v2.json', data_dir)
        persisted = json.loads(settings_file.read_text(encoding='utf-8'))['settings']
        require(persisted['organizeEpoch'] and persisted['organizeFromTs'] is not None, 'saving did not establish new organization consent')
        require(all(persisted[k] == saved[k] for k in ('captureEnabled', 'organizeEnabled', 'autoDecay', 'memoryProvider', 'memoryModel')), 'disk did not retain the submitted settings')
        page.keyboard.press('Escape')
        expect(dialog).to_be_hidden()

        stage[0] = 'connect the isolated workspace'
        composer = page.locator('[data-composer-input][contenteditable="true"]').first
        # 新版宿主在首次启动时已自动注册默认工作区，输入框直接可用；
        # 「添加工作区」换成了原生目录对话框，Playwright 驱动不了，也不再需要。
        try:
            expect(composer).to_be_visible(timeout=TIMEOUT)
        except Exception:
            picker = page.get_by_role('button', name=re.compile(r'^(Select workspace|选择工作区)$'))
            if picker.count():
                picker.first.click()
                item = page.get_by_role('menuitem', name=re.compile(r'^(Default workspace|默认工作区)$'))
                if item.count():
                    item.first.click()
            expect(composer).to_be_visible(timeout=TIMEOUT)

        stage[0] = 'default model and isolated model catalog'
        selector = page.get_by_role('button', name=re.compile(r'^(Select model|请选择模型|选择模型)', re.I))
        expect(selector).to_be_visible()
        selector.click()
        rows = page.locator('[data-provider-id][data-model-id]:visible')
        synthetic = rows.and_(page.locator('[data-provider-id="memex-smoke"][data-model-id="synthetic"]'))
        expect(synthetic.first).to_be_visible()
        catalog = set(tuple(pair) for pair in rows.evaluate_all(
            'nodes => nodes.map(node => [node.dataset.providerId, node.dataset.modelId])'))
        require(catalog == {('memex-smoke', 'synthetic')}, 'visible model catalog is not exclusively synthetic')
        synthetic.first.click()
        expect(selector).to_contain_text(re.compile('Synthetic', re.I))

        stage[0] = 'real GUI prompt and durable plugin capture'
        composer = page.locator('[data-composer-input][contenteditable="true"]').first
        expect(composer).to_be_visible()
        composer.fill(PROMPT)
        with page.expect_response(lambda r: urlsplit(r.url).path == '/api/session/prompt' and r.request.method == 'POST',
                                  timeout=TIMEOUT) as admitted:
            composer.press('Enter')
        require(admitted.value.ok, 'DSH did not accept the GUI prompt')
        expect(page.get_by_text(REPLY, exact=True).first).to_be_visible(timeout=TIMEOUT)
        deadline = time.monotonic() + TIMEOUT / 1000
        while True:
            records = journal(root)
            captured = [row for row in records if row.get('user') == PROMPT and row.get('assistant') == REPLY]
            if captured or time.monotonic() >= deadline:
                break
            time.sleep(0.15)
        require(len(captured) == 1 and len(records) == 2, 'expected one complete new turn and the one historical row')

        stage[0] = 'organize through mounted settings UI'
        _, panel, status = settings(page, stage)
        stage[0] = 'organize through mounted settings UI'
        require(status['journalRecords'] == 2, 'status did not observe the durable turn')
        organized = action(page, 'organize', panel.get_by_role('button', name='立即整理', exact=True), 'POST')
        require(organized.get('episodes') == 2, 'organizer did not emit two new episodes')
        projections = list((root / '02-事' / '自动记事').glob('*.markdown'))
        require(not projections, 'the retired projection files must not be written any more')
        event_node = next((root / '02-事').glob('*烤蓝莓松饼.md'), None)
        require(event_node is not None, 'missing formal event node for the first episode')
        event_text = event_node.read_text(encoding='utf-8')
        require('origin: memex-auto' in event_text and captured[0]['id'] in event_text,
                'formal event node did not keep its auto origin and source')
        routed = root / '03-物' / '书桌灯泡.md'
        routed_text = routed.read_text(encoding='utf-8')
        require('kind: fact' in routed_text and '还换了书桌灯泡。' in routed_text and captured[0]['id'] in routed_text,
                'formal branch node must retain its type and source')
        require('书桌灯泡.md' in (root / '03-物' / '_目录.md').read_text(encoding='utf-8'), 'branch index did not link the node')
        require(len(list((root / '02-事').glob('*烤蓝莓松饼.md'))) == 1, 'missing formal event node')
        expect(panel.get_by_text(re.compile(r'2 条记事')).first).to_be_visible()

        stage[0] = 'search and read both cited episodes through UI'
        for query, quote in [('蓝莓松饼', '今天烤了蓝莓松饼。'), ('书桌灯泡', '还换了书桌灯泡。')]:
            panel.get_by_role('textbox', name='搜索记忆库').fill(query)
            found = action(page, 'search', panel.get_by_role('button', name='搜索', exact=True))
            episodes = [row for row in found['hits'] if row.get('type') == 'episode' and query in row['title']]
            require(len(episodes) == 1, 'search did not find exactly one expected episode')
            hit = episodes[0]
            result = action(page, 'read', panel.get_by_role('button', name=hit['title'], exact=True))['episode']
            require(result['id'] == hit['id'] and result['quote'] == quote and result['sourceId'] == captured[0]['id'],
                    'retrieved episode does not cite the captured turn exactly')
            expect(panel.locator('[data-memex-detail]')).to_contain_text(quote)

        stage[0] = 'preview, confirm and verify backup of changed fixture node'
        plan = action(page, 'decay-plan', panel.get_by_role('button', name='预览衰减', exact=True))
        expect(panel.locator('[data-memex-decay-plan]')).to_be_visible()
        require(plan['count'] >= 1, 'fixture has no decay candidate')
        changes = {row['relative']: row for row in plan['changes'] if row['oldImportance'] != row['newImportance']}
        require(changes, 'decay did not preview any importance change')
        before = {relative: within(root / relative, root).read_bytes() for relative in changes}
        apply_button = panel.get_by_role('button', name='应用本次衰减', exact=True)
        expect(apply_button).to_be_disabled()
        panel.get_by_role('checkbox', name='已查看预览，确认应用并保留原文件备份').check()
        applied = action(page, 'decay-apply', apply_button, 'POST')
        require(applied['count'] == plan['count'] and applied['planId'] == plan['planId'], 'applied decay differs from preview')
        backup = within(Path(applied['backupDir']), data_dir)
        require(backup.is_relative_to(data_dir / 'backups'), 'backup not in configured backup directory')
        manifest = json.loads(within(backup / 'manifest.json', backup).read_text(encoding='utf-8'))
        require(manifest['planId'] == plan['planId'], 'backup manifest plan ID mismatch')
        entries = {row['path']: row['backup'] for row in manifest['files']}
        for relative, initial in before.items():
            require(within(backup / entries[relative], backup).read_bytes() == initial, 'backup bytes differ from original node')
            require(within(root / relative, root).read_bytes() != initial, 'previewed node did not change on disk')
        expect(panel.get_by_text(re.compile(r'衰减已应用')).first).to_be_visible()
        print('PASS: 401 before auth; Settings defaults and saved consent; synthetic GUI turn + journal; 2 searchable cited episodes; decay + exact backup')
    except Exception:
        if page and page.url.startswith(origin + '/') and not parse_qs(urlsplit(page.url).query).get('token'):
            try:
                dom = page.evaluate('''() => ({ title: document.title, text: document.body?.innerText?.slice(0, 600),
                    buttons: Array.from(document.querySelectorAll('button,[role="button"], [role="menuitem"]')).filter(x => x.getBoundingClientRect().width > 0).slice(0, 45).map(x => x.getAttribute('aria-label') || x.textContent?.trim().slice(0, 70)),
                    dialogs: Array.from(document.querySelectorAll('[role="dialog"]')).map(x => x.getAttribute('aria-label')),
                    memex: Boolean(document.querySelector('[data-memex-settings]')),
                    boot: window.__DSH_BOOT__?.entries?.filter(e => String(e?.id).includes('memex')).map(e => ({ id: e.id, inject: e.inject })),
                    loader: Boolean(window.__ModuleLoader__) })''')
                token = parse_qs(urlsplit(launch).query)['token'][0]
                details = json.dumps({'ui': dom, 'observed': observed[-16:]}, ensure_ascii=False).replace(token, '[REDACTED]')
                print(f'Isolated UI diagnostics: {details}', file=sys.stderr)
            except Exception:
                pass
        raise
    finally:
        browser.close()


def main():
    stage = ['runner inputs']
    try:
        launch = os.environ['MEMEX_SMOKE_URL']
        parsed = urlsplit(launch)
        require(parsed.scheme == 'http' and parsed.hostname == '127.0.0.1' and parsed.port not in (None, 50058, 64574)
                and parsed.username is None and parsed.password is None and parsed.path in ('', '/')
                and not parsed.fragment and bool(parse_qs(parsed.query).get('token')),
                'expected the disposable 127.0.0.1 launch URL with an explicit test port and token')
        origin = urljoin(launch, '/').rstrip('/')
        root, data_dir = folder('MEMEX_SMOKE_ROOT'), folder('MEMEX_SMOKE_DATA')
        require(not root.is_relative_to(data_dir) and not data_dir.is_relative_to(root), 'fixture and data directories must be separate')
        phase = os.environ['MEMEX_SMOKE_PHASE']
        require(phase in ('initial', 'restart'), 'runner must provide an isolated test phase')
        with sync_playwright() as playwright:
            run(playwright, launch, origin, root, data_dir, stage, phase)
    except Exception as exc:
        # Playwright call logs can include the launch URL. Never print the exception text or a traceback.
        print(f'FAIL [{stage[0]}]: {type(exc).__name__}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
