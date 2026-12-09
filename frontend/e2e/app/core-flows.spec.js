import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { findUnreachableContent } from './unreachable.js';

/**
 * The journey one person takes through a fresh install, in order: set it up,
 * sign out and back in, open a volume, upload a file, share one with someone
 * who has no account. Each step depends on the one before it, as it would for
 * that person, so the steps share a page and run in sequence.
 *
 * The unit suites cover each of these in pieces. What they cannot cover is the
 * pieces together in a browser, against the server the image runs — which is
 * where a working API and a working component can still add up to a screen
 * that does nothing.
 */
test.describe.configure({ mode: 'serial' });

const admin = {
  email: 'admin@example.com',
  username: 'admin',
  password: 'correct-horse-battery',
};
const volume = path.join(process.env.E2E_ROOT, 'volumes', 'Projects');

let page;

// Every script the page asked for, so a test can say what was loaded when.
const requested = [];
/**
 * The same requests with their method, for the cases that have to tell two
 * calls to one address apart: the folder a drop lands in is reserved and given
 * back at `/api/upload/folder-session`, with a `POST` and a `DELETE`.
 */
const asked = [];
const loadedUploader = () => requested.some((url) => /\/assets\/uploadEngine-[^/]*\.js$/.test(url));

/**
 * Anything the page threw, for the whole journey.
 *
 * A render that dies leaves the screen it was drawing half built and takes every
 * later one with it, and none of that is an assertion any single step would fail
 * on — the thing being clicked is usually still there. So the errors are
 * collected across the journey and read at the end.
 */
const thrown = [];

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  page.on('request', (request) => {
    requested.push(request.url());
    asked.push(`${request.method()} ${request.url()}`);
  });
  page.on('pageerror', (error) => thrown.push(error.message));
});

test.afterAll(async () => {
  await page.close();
});

test('the first visit sets up an administrator and signs them in', async () => {
  await page.goto('/');

  await page.locator('#setup-email').fill(admin.email);
  await page.locator('#setup-password').fill(admin.password);
  await page.locator('#setup-password-confirm').fill(admin.password);
  await page.locator('button[type="submit"]').click();

  // Signed in straight away, on the list of volumes — the tab says so, and
  // says which instance: the name Settings → Branding gives it.
  await expect(page).toHaveTitle('Volumes | Explorer');
  await expect(page.getByText(admin.email)).toBeVisible();
});

/** Press `key` until `target` has focus, as someone without a mouse would. */
const pressUntilFocused = async (key, target, limit = 50) => {
  await expect(target).toBeVisible();
  for (let presses = 0; presses < limit; presses += 1) {
    await page.keyboard.press(key);
    if (await target.evaluate((element) => element === document.activeElement)) return;
  }
  throw new Error(`${key} never reached ${target}`);
};

test('signing out returns to the sign-in screen, and the username signs back in', async () => {
  // By keyboard alone. The account menu is the only way to Sign out, and its
  // toggle was once a div: clickable, but out of reach of every key. The exact
  // name is what a screen reader reads and what voice control answers to — the
  // word for the control, then the name and address shown on it.
  const account = page.getByRole('button', {
    name: `Account ${admin.username} ${admin.email}`,
    exact: true,
  });
  await pressUntilFocused('Tab', account);
  await page.keyboard.press('Enter');
  await expect(account).toHaveAttribute('aria-expanded', 'true');

  // The menu opens above its toggle, so its entries come before it.
  await pressUntilFocused('Shift+Tab', page.getByRole('button', { name: 'Sign out' }));
  await page.keyboard.press('Enter');

  await expect(page.locator('#login-identifier')).toBeVisible();

  // The username, not the email address: the account was created with only an
  // address, and the username it was given from it is enough to sign in.
  await page.locator('#login-identifier').fill(admin.username);
  await page.locator('#login-password').fill(admin.password);
  await page.locator('button[type="submit"]').click();

  await expect(page).toHaveTitle('Volumes | Explorer');
});

test('a volume opens by its address and lists what is in it', async () => {
  // Opened by URL rather than by clicking: the address is served by the
  // single-page fallback, which only exists when the server has a build to
  // serve — exactly the route the unit suites never register.
  await page.goto('/browse/Projects');

  await expect(page.getByRole('button', { name: 'Select notes.txt' })).toBeVisible();
  await expect(page).toHaveTitle('Projects | Explorer');
});

test('an uploaded file reaches the disk and the listing', async () => {
  const content = 'uploaded through the browser\n';

  // Uppy comes with the first upload, not with the page: signing in and
  // opening a folder have not asked for it.
  expect(loadedUploader()).toBe(false);

  await page.getByRole('button', { name: 'New' }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload File' }).click(),
  ]);
  await chooser.setFiles({
    name: 'report.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from(content),
  });

  await expect(page.getByRole('button', { name: 'Select report.txt' })).toBeVisible({
    timeout: 15_000,
  });
  // The listing could be showing what the client expects rather than what
  // happened; the disk cannot.
  await expect
    .poll(() => {
      const file = path.join(volume, 'report.txt');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    })
    .toBe(content);
  expect(loadedUploader()).toBe(true);
});

/** What a file holds on the disk, or null while it is not there. */
const onDisk = (...parts) => {
  const file = path.join(volume, ...parts);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
};

test('a whole folder chosen in the picker arrives with its tree', async () => {
  const source = path.join(process.env.E2E_ROOT, 'to-upload', 'Carnets');
  fs.mkdirSync(path.join(source, 'sous'), { recursive: true });
  fs.writeFileSync(path.join(source, 'a.txt'), 'premier\n');
  fs.writeFileSync(path.join(source, 'sous', 'b.txt'), 'second\n');

  await page.getByRole('button', { name: 'New' }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload Folder' }).click(),
  ]);
  await chooser.setFiles(source);

  await expect.poll(() => onDisk('Carnets', 'a.txt'), { timeout: 15_000 }).toBe('premier\n');
  await expect.poll(() => onDisk('Carnets', 'sous', 'b.txt')).toBe('second\n');
  await expect(page.getByRole('button', { name: 'Select Carnets' })).toBeVisible();
});

/**
 * One drop, one folder — measured against a real server.
 *
 * A drop is handed to the uploader in slices of two hundred and fifty so the
 * tab keeps answering, and the uploader starts an upload run for every slice it
 * is given. Each run asks the server where to put its files, and the server
 * creates that folder: so a drop that takes several slices created several
 * folders, each one taking the next free name. Reported from a real drop of
 * 2200 files as twenty-eight `folder-session` calls and twenty-eight folders,
 * the last answering `ardoise (15)`.
 *
 * Six hundred files is three slices, which is three runs — the smallest drop
 * that has a gap between two runs at all. The count is read from the requests
 * the page actually made and from the directories that actually exist, because
 * the defect was invisible from inside the uploader: every run believed it was
 * the first.
 */
test('a folder handed over in several slices lands in one folder', async () => {
  test.setTimeout(240_000);
  const source = path.join(process.env.E2E_ROOT, 'to-upload', 'ardoise');
  fs.mkdirSync(source, { recursive: true });
  for (let index = 0; index < 600; index += 1) {
    fs.writeFileSync(path.join(source, `note-${index}.txt`), 'x');
  }
  const from = requested.length;

  await page.getByRole('button', { name: 'New' }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload Folder' }).click(),
  ]);
  await chooser.setFiles(source);

  // Waited on the last file rather than the first: the folders appeared one per
  // run, so a count read while the first run is still going says nothing.
  await expect.poll(() => onDisk('ardoise', 'note-599.txt'), { timeout: 180_000 }).toBe('x');

  const sessions = requested
    .slice(from)
    .filter((url) => url.includes('/api/upload/folder-session'));
  expect(sessions).toHaveLength(1);
  expect(fs.readdirSync(volume).filter((name) => name.startsWith('ardoise'))).toEqual(['ardoise']);
});

/**
 * And the same count when the reader presses stop.
 *
 * Stopping was where the folders really multiplied: every run still to come
 * asked for one of its own, and the name the batch had taken was occupied, so
 * each got the next. Reported as `ardoise` through `ardoise (15)` seconds
 * apart, from one drop and one press of the cross.
 *
 * What is counted is what the page asked the server for, after a pause long
 * enough for anything still in flight to have asked. A reader who stops an
 * upload is owed one folder at most — the one the batch had already taken.
 */
test('cancelling a drop asks for no further folder', async () => {
  test.setTimeout(240_000);
  const source = path.join(process.env.E2E_ROOT, 'to-upload', 'brouillon');
  fs.mkdirSync(source, { recursive: true });
  for (let index = 0; index < 600; index += 1) {
    fs.writeFileSync(path.join(source, `page-${index}.txt`), 'y');
  }
  const from = asked.length;

  await page.getByRole('button', { name: 'New' }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload Folder' }).click(),
  ]);
  await chooser.setFiles(source);

  const stop = page.getByRole('button', { name: 'Cancel' }).first();
  await stop.click();
  // Long enough for a run that was already on its way to have asked, which is
  // the whole point: the folders appeared after the press, not before it.
  await page.waitForTimeout(8_000);

  // Reservations only: cancelling also gives back what the batch had reserved,
  // which is a `DELETE` to the same address and the opposite of a folder being
  // asked for.
  const sessions = asked
    .slice(from)
    .filter((entry) => entry.startsWith('POST ') && entry.includes('/api/upload/folder-session'));
  expect(sessions.length).toBeLessThanOrEqual(1);
  expect(
    fs.readdirSync(volume).filter((name) => name.startsWith('brouillon')).length
  ).toBeLessThanOrEqual(1);
});

/**
 * Stopping a drop while it is still being handed over.
 *
 * A large drop goes to the uploader in slices with the page given back between
 * them, so a reader who presses stop lands in the middle of that, with part of
 * it not yet given over. What this holds is the end of that story against a
 * real server: the row goes rather than sitting in its cancelling state, one
 * folder was asked for and one exists, and no more files go out afterwards.
 *
 * What it does *not* hold is the defect that made the hand-over carry on after
 * the press — the record of what had been called off was wiped by the cleanup
 * that runs when a stopped run reports itself complete. That was found here,
 * at ten thousand files, where the slices went on at 2500, 5000 and 7500 and
 * the panel sat at "Uploading 10000 items" until the tab was closed; but ten
 * thousand files held at once takes this browser down and every case after it
 * with it, and at three thousand the two versions cannot be told apart — put
 * the defect back and this case still passes. The case that holds it is
 * `stays cancelled when the uploader reports the run it stopped`, in
 * frontend/src/composables/uploadBatch.spec.js, which fires the event the
 * cleanup hangs off and counts the slices that follow.
 */
test('stopping a drop while it is still being handed over takes the row away', async () => {
  test.setTimeout(300_000);
  const source = path.join(process.env.E2E_ROOT, 'to-upload', 'ardoise-xl');
  fs.mkdirSync(source, { recursive: true });
  for (let index = 0; index < 3_000; index += 1) {
    fs.writeFileSync(path.join(source, `n-${index}.txt`), 'z');
  }
  const from = asked.length;

  // Held back so nothing finishes on its own: what is measured is the stop.
  await page.route('**/api/upload/**', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    await route.continue();
  });

  await page.getByRole('button', { name: 'New' }).click();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Upload Folder' }).click(),
  ]);
  await chooser.setFiles(source);

  const stop = page.getByRole('button', { name: 'Cancel' }).first();
  await expect(stop).toBeVisible({ timeout: 60_000 });
  // Pressed while the count is still climbing, which is when a reader presses
  // it and the only moment this defect exists.
  const handedWhenPressed = Number(
    (await page.locator('[role="status"] h3').innerText()).replace(/\D/g, '')
  );
  await stop.click();

  // The row goes, rather than sitting in its cancelling state for good.
  await expect(page.getByRole('button', { name: 'Cancel' })).toHaveCount(0, { timeout: 60_000 });

  /**
   * And nothing more goes out, which is the half that says the stop was real.
   *
   * The row going is not enough on its own: with the record of the cancel
   * wiped, the loop hands the rest over, the uploader takes them, and the row
   * is replaced rather than kept — it goes either way. What only happens when
   * the stop holds is that the sending stops: the count of upload requests
   * settles instead of climbing through the files that had not gone out yet.
   */
  const sentSoFar = () =>
    requested.filter((url) => url.includes('/api/upload/tus') || url.endsWith('/api/upload'))
      .length;
  await page.waitForTimeout(4_000);
  const settled = sentSoFar();
  await page.waitForTimeout(12_000);
  expect(sentSoFar()).toBe(settled);
  await page.unroute('**/api/upload/**');

  // And the press did land while the drop was still going over, which is the
  // only moment this defect exists.
  expect(handedWhenPressed).toBeLessThan(3_000);
  const sessions = asked
    .slice(from)
    .filter((entry) => entry.includes('/api/upload/folder-session'))
    .map((entry) => entry.split(' ')[0]);
  // One folder asked for, and that same folder asked back: reserving it is a
  // `mkdir`, so a drop nobody finished would otherwise leave the name held and
  // send the next try to `ardoise-xl (1)`.
  expect(sessions).toEqual(['POST', 'DELETE']);

  /**
   * And never a second name, which is what the defects behind this produced.
   *
   * Whether `ardoise-xl` itself is still there is the server's answer and not
   * this case's business: files were going out while the stop was pressed, and
   * one that landed keeps the folder, where a folder nothing reached goes. What
   * holds that distinction is the service's own suite, in
   * backend/tests/services/folder-upload-release.test.js.
   */
  const folders = fs.readdirSync(volume).filter((name) => name.startsWith('ardoise-xl'));
  expect(folders.filter((name) => name !== 'ardoise-xl')).toEqual([]);
});

/**
 * Dropped from the desktop, onto a page that has not loaded the uploader yet.
 *
 * The drop arrives before Uppy does; the page has to keep the browser from
 * opening the file in its place, read what was dropped while it still can,
 * and hand it over once the uploader has come. A fresh tab, so nothing earlier
 * has loaded it.
 */
test('a file dropped before the uploader has loaded reaches the disk', async () => {
  // Loaded afresh: whatever the earlier uploads loaded is gone with the page.
  const from = requested.length;
  const engineSince = () =>
    requested.slice(from).some((url) => /\/assets\/uploadEngine-[^/]*\.js$/.test(url));
  await page.goto('/browse/Projects');
  await expect(page.getByRole('button', { name: 'Select notes.txt' })).toBeVisible();
  expect(engineSince()).toBe(false);

  const outcome = await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(
      new File(['dropped from the desktop\n'], 'dropped.txt', { type: 'text/plain' })
    );
    const target = document.querySelector('.upload-drop-target');
    target.dispatchEvent(
      new DragEvent('dragover', { dataTransfer: transfer, bubbles: true, cancelable: true })
    );
    const drop = new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true });
    target.dispatchEvent(drop);
    return { prevented: drop.defaultPrevented };
  });

  // Not opened by the browser in place of the page.
  expect(outcome.prevented).toBe(true);
  await expect
    .poll(() => onDisk('dropped.txt'), { timeout: 15_000 })
    .toBe('dropped from the desktop\n');
  expect(engineSince()).toBe(true);
  await expect(page).toHaveURL(/\/browse\/Projects$/);
});

test('a shared link opens for someone with no account, and opens nothing else', async ({
  browser,
}) => {
  await page.getByRole('button', { name: 'Select notes.txt' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create Share Link' }).click();

  const linkField = dialog.locator('input[readonly]').first();
  await expect(linkField).toHaveValue(/\/share\/[A-Za-z0-9_-]+$/);
  const link = await linkField.inputValue();

  // A separate browser context has none of the administrator's cookies: this
  // is a stranger who was sent the link.
  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const strangerPage = await stranger.newPage();
    await strangerPage.goto(link);
    await expect(strangerPage.getByRole('button', { name: 'Select notes.txt' })).toBeVisible();
    // The tab names what was shared, and the instance, for somebody with no
    // account — not the token, which is all the address holds at this level.
    await expect(strangerPage).toHaveTitle('notes.txt | Explorer');

    // The file itself, through the address the dialog hands out for it.
    const response = await stranger.request.get(link.replace('/share/', '/api/share/'));
    expect(response.status()).toBe(200);
    expect(await response.text()).toBe('hello from the e2e volume\n');

    // And the link is the only way in: the volume it came from is still shut.
    await strangerPage.goto('/browse/Projects');
    await expect(strangerPage.locator('#login-identifier')).toBeVisible();
  } finally {
    await stranger.close();
  }
});

const trashDirectory = path.join(volume, '.nextexplorer', 'trash');
/**
 * What the trash holds on disk: the items, not their descriptions.
 *
 * Read through a poll wherever it should be empty: content leaves the trash by
 * being linked under its new name and then unlinked from the old one, so at the
 * instant the restored file is readable its payload can still be there. Read
 * once, the assertion is a race — and it lost one on CI.
 */
const trashPayloads = () =>
  fs.existsSync(trashDirectory)
    ? fs.readdirSync(trashDirectory).filter((name) => !name.endsWith('.json'))
    : [];

/**
 * Deleting is a rename into the volume's own reserved space: the file leaves
 * the folder, its bytes wait on the same disk, and restoring puts back exactly
 * what was there. Checked on the disk, not only in the listing.
 */
test('a deleted file goes to the trash and comes back as it was', async () => {
  const content = 'uploaded through the browser\n';
  const file = path.join(volume, 'report.txt');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select report.txt' }).click();
  await page.keyboard.press('Delete');

  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('will go to the trash');
  await dialog.getByRole('button', { name: 'Move to Trash' }).click();

  await expect.poll(() => fs.existsSync(file)).toBe(false);
  await expect.poll(() => trashPayloads().length).toBe(1);
  expect(fs.readFileSync(path.join(trashDirectory, trashPayloads()[0]), 'utf8')).toBe(content);

  await page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(page).toHaveURL(/\/trash$/);
  await page.getByRole('checkbox', { name: 'Select report.txt' }).check();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();

  await expect
    .poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null))
    .toBe(content);
  await expect.poll(() => trashPayloads()).toEqual([]);
  await expect(page.getByText('The trash is empty.')).toBeVisible();
});

test('deleting for good from the trash takes the bytes off the disk', async () => {
  const file = path.join(volume, 'notes.txt');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select notes.txt' }).click();
  await page.keyboard.press('Delete');
  await page.getByRole('dialog').getByRole('button', { name: 'Move to Trash' }).click();
  await expect.poll(() => fs.existsSync(file)).toBe(false);
  await expect.poll(() => trashPayloads().length).toBe(1);

  await page.goto('/trash');
  await page.getByRole('checkbox', { name: 'Select notes.txt' }).check();
  await page.getByRole('button', { name: 'Delete permanently' }).click();

  // Asked first: nothing leaves the trash on one click.
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('removed for good');
  expect(trashPayloads()).toHaveLength(1);
  await dialog.getByRole('button', { name: 'Delete permanently' }).click();

  await expect.poll(() => fs.readdirSync(trashDirectory)).toEqual([]);
  expect(fs.existsSync(file)).toBe(false);
});

/**
 * A deleted folder is one item in the trash, and what is inside it can still
 * come back on its own — to its place inside the folder, while the rest stays.
 */
test('one file comes back out of a deleted folder, and the rest stays in the trash', async () => {
  const folder = path.join(volume, 'client');
  fs.mkdirSync(path.join(folder, 'drafts'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'brief.txt'), 'the brief\n');
  fs.writeFileSync(path.join(folder, 'drafts', 'v1.txt'), 'first draft\n');
  fs.writeFileSync(path.join(folder, 'drafts', 'v2.txt'), 'second draft\n');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select client' }).click();
  await page.keyboard.press('Delete');
  await page.getByRole('dialog').getByRole('button', { name: 'Move to Trash' }).click();
  await expect.poll(() => fs.existsSync(folder)).toBe(false);
  await expect.poll(() => trashPayloads().length).toBe(1);
  const [payload] = trashPayloads();

  await page.goto('/trash');
  await page.getByRole('button', { name: 'Open client' }).click();
  await expect(page).toHaveURL(/\/trash\?item=/);
  await page.getByRole('button', { name: 'Open drafts' }).click();
  await page.getByRole('checkbox', { name: 'Select v2.txt' }).check();
  await page.getByRole('button', { name: 'Restore', exact: true }).click();

  const restored = path.join(folder, 'drafts', 'v2.txt');
  await expect
    .poll(() => (fs.existsSync(restored) ? fs.readFileSync(restored, 'utf8') : null))
    .toBe('second draft\n');
  // Only that file left the trash: the rest of the folder is still in it, and
  // still listed there.
  expect(fs.readdirSync(folder)).toEqual(['drafts']);
  expect(fs.existsSync(path.join(trashDirectory, payload, 'drafts', 'v2.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(trashDirectory, payload, 'drafts', 'v1.txt'), 'utf8')).toBe(
    'first draft\n'
  );
  await expect(page.getByRole('checkbox', { name: 'Select v1.txt' })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Select v2.txt' })).toHaveCount(0);

  // The rest still comes back whole. Its name is taken now, by the folder the
  // file went back into, so it takes a suffix rather than replacing it.
  await page.getByRole('button', { name: 'Restore whole folder' }).click();
  await expect(page).toHaveURL(/\/trash$/);
  const rest = path.join(volume, 'client (1)');
  await expect.poll(() => fs.existsSync(path.join(rest, 'drafts', 'v1.txt'))).toBe(true);
  expect(fs.readFileSync(path.join(rest, 'brief.txt'), 'utf8')).toBe('the brief\n');
  expect(fs.readFileSync(restored, 'utf8')).toBe('second draft\n');
  await expect.poll(() => trashPayloads()).toEqual([]);
});

/**
 * Restoring into a folder chosen with the dialog a move uses: the file lands
 * in that folder, not where it was deleted from.
 */
test('a deleted file can be restored into another folder', async () => {
  const archive = path.join(volume, 'archive');
  fs.mkdirSync(archive, { recursive: true });
  const file = path.join(volume, 'invoice.txt');
  fs.writeFileSync(file, 'invoice 42\n');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select invoice.txt' }).click();
  await page.keyboard.press('Delete');
  await page.getByRole('dialog').getByRole('button', { name: 'Move to Trash' }).click();
  await expect.poll(() => fs.existsSync(file)).toBe(false);
  await expect.poll(() => trashPayloads().length).toBe(1);

  await page.goto('/trash');
  await page.getByRole('checkbox', { name: 'Select invoice.txt' }).check();
  await page.getByRole('button', { name: 'Restore to…' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Restore to');
  await dialog.getByRole('option', { name: 'Projects' }).click();
  await dialog.getByRole('option', { name: 'archive' }).click();
  await dialog.getByRole('button', { name: 'Restore here' }).click();

  const landed = path.join(archive, 'invoice.txt');
  await expect
    .poll(() => (fs.existsSync(landed) ? fs.readFileSync(landed, 'utf8') : null))
    .toBe('invoice 42\n');
  expect(fs.existsSync(file)).toBe(false);
  await expect.poll(() => trashPayloads()).toEqual([]);
  await expect(page.getByText('The trash is empty.')).toBeVisible();
});

/**
 * A deleted script can be read before deciding: a right click, Preview, and the
 * editor shows it — read only, nothing to save — then Close is back in the trash.
 */
test('a deleted script is read in the editor from the right-click menu, and cannot be changed', async () => {
  const script = path.join(volume, 'deploy.sh');
  fs.writeFileSync(script, '#!/bin/sh\necho deployed\n');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select deploy.sh' }).click();
  await page.keyboard.press('Delete');
  await page.getByRole('dialog').getByRole('button', { name: 'Move to Trash' }).click();
  await expect.poll(() => fs.existsSync(script)).toBe(false);
  await expect.poll(() => trashPayloads().length).toBe(1);

  await page.goto('/trash');
  await page.locator('[data-trash-row]', { hasText: 'deploy.sh' }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Preview' }).click();

  await expect(page).toHaveURL(/\/trash\/view\//);
  await expect(page.getByText('In the trash · read only')).toBeVisible();
  const content = page.locator('.cm-content');
  await expect(content).toContainText('echo deployed');
  await expect(content).toHaveAttribute('contenteditable', 'false');
  await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Close' }).click();
  await expect(page).toHaveURL(/\/trash$/);
  // Read, not restored: it is still in the trash, as it was.
  expect(trashPayloads()).toHaveLength(1);
  expect(fs.readFileSync(path.join(trashDirectory, trashPayloads()[0]), 'utf8')).toBe(
    '#!/bin/sh\necho deployed\n'
  );
});

/**
 * A shared file sent to the trash: its link stops working at once, the delete
 * dialog having said so; restored with "Restore the share links", the very same
 * link works again for someone with no account.
 */
test('a shared file sent to the trash comes back with its link', async ({ browser }) => {
  const file = path.join(volume, 'plan.txt');
  fs.writeFileSync(file, 'the plan\n');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select plan.txt' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();
  const shareDialog = page.getByRole('dialog');
  await shareDialog.getByRole('button', { name: 'Create Share Link' }).click();
  const linkField = shareDialog.locator('input[readonly]').first();
  await expect(linkField).toHaveValue(/\/share\/[A-Za-z0-9_-]+$/);
  const shareUrl = (await linkField.inputValue()).replace('/share/', '/api/share/');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select plan.txt' }).click();
  await page.keyboard.press('Delete');
  const deleteDialog = page.getByRole('dialog');
  await expect(deleteDialog).toContainText('stops working while the content is in the trash');
  await deleteDialog.getByRole('button', { name: 'Move to Trash' }).click();
  await expect.poll(() => fs.existsSync(file)).toBe(false);

  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    expect((await stranger.request.get(shareUrl)).status()).toBe(404);

    await page.goto('/trash');
    await expect(page.locator('[data-trash-row]', { hasText: 'plan.txt' })).toContainText('Shared');
    await page.getByRole('checkbox', { name: 'Select plan.txt' }).check();
    await page.getByRole('button', { name: 'Restore', exact: true }).click();
    const question = page.getByRole('dialog');
    await expect(question).toContainText('What about the share links?');
    await question.getByRole('button', { name: 'Restore the share links' }).click();
    await expect.poll(() => fs.existsSync(file)).toBe(true);

    const back = await stranger.request.get(shareUrl);
    expect(back.status()).toBe(200);
    expect(await back.text()).toBe('the plan\n');
  } finally {
    await stranger.close();
  }
});

/**
 * A file longer than the window has to be reachable in the editor.
 *
 * Reported as #10, against Firefox, and it was broken in every browser:
 * CodeMirror grows with its document unless it is told to fill its host, and
 * the page's own root clips. So a 900-line file drew 20,000 px of editor with
 * no viewport anywhere to scroll, and the wheel moved nothing.
 *
 * The component's side of this is covered in two engines by
 * `e2e/editor-scroll.spec.js`. What only the real view can show is the other
 * half: that the chain of heights from the page down to the editor is
 * unbroken, which is one `min-h-0` away from being false again.
 */
test('a file longer than the window scrolls inside the editor', async () => {
  const file = path.join(volume, 'long-notes.md');
  fs.writeFileSync(
    file,
    Array.from({ length: 900 }, (_, index) => `line ${index + 1} of a long file`).join('\n')
  );

  await page.goto('/editor/Projects/long-notes.md');
  const scroller = page.locator('.cm-scroller');
  await expect(page.locator('.cm-content')).toContainText('line 1 of a long file');

  const sizes = await scroller.evaluate((el) => ({
    visible: el.clientHeight,
    document: el.scrollHeight,
  }));
  // A viewport over the document rather than the whole of it.
  expect(sizes.visible).toBeLessThan(sizes.document / 4);

  const box = await scroller.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, 1500);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(50);

  // And the page itself still clips nothing: whatever the editor does not
  // show is inside it, not hanging off the bottom of the window.
  const overflow = await page.evaluate(() => {
    const root = document.querySelector('#app > div');
    return root.scrollHeight - root.clientHeight;
  });
  expect(overflow).toBeLessThanOrEqual(2);
});

/**
 * What is typed must not move what it is typed into.
 *
 * The strip above the editor carries the controls and, while anything is
 * unsaved, a phrase saying so — and that phrase appears on the first character
 * typed. The strip used to wrap, so in a narrow window that one phrase pushed
 * the controls onto a second line: the strip grew by its own height, and the
 * editor below it moved down and shrank, on the keystroke that caused it. The
 * line being typed slides out from under the finger typing it, and CodeMirror
 * remeasures and redraws its content in the middle of whatever the keyboard is
 * doing — which on a touch device is a composition, the one thing its own
 * source says it handles badly when the content changes underneath it.
 *
 * A narrow window rather than a phone in particular, because width is what
 * decides it: two panes side by side put a desktop window in the same place.
 * It is checked in a browser because nothing below one can see it — it is a
 * line break in a flex container, decided by the widths of eight siblings and
 * the length of a translated phrase.
 */
test('typing does not move the editor in a narrow window', async ({ browser, baseURL }) => {
  fs.writeFileSync(path.join(volume, 'narrow.txt'), 'the quick brown fox\n'.repeat(40));

  // The administrator's own session, in a window the width of a phone — or of
  // half a split screen.
  const narrow = await browser.newContext({
    storageState: await page.context().storageState(),
    viewport: { width: 412, height: 800 },
    baseURL,
    locale: 'en-US',
  });
  try {
    const small = await narrow.newPage();
    await small.goto('/editor/Projects/narrow.txt');
    await expect(small.locator('.cm-content')).toContainText('the quick brown fox');

    const where = () =>
      small.locator('.cm-scroller').evaluate((el) => {
        const box = el.getBoundingClientRect();
        return { top: Math.round(box.top), height: Math.round(box.height) };
      });
    const before = await where();

    await small.locator('.cm-line').first().click();
    await small.keyboard.type('x');

    // The phrase this is about is really there — otherwise the editor would be
    // steady for the uninteresting reason that nothing was added to the strip.
    await expect(small.getByText('Unsaved changes')).toBeVisible();
    expect(await where()).toEqual(before);
  } finally {
    await narrow.close();
  }
});

/**
 * A document in a browser tab of its own.
 *
 * The request was to keep documents open while browsing elsewhere, several at
 * a time (nxzai/NextExplorer#303), and the answer is an address rather than a
 * tab bar inside the application. What cannot be proved anywhere but in a
 * browser is the part that decides whether the feature exists at all: that the
 * double click really opens a second tab — `window.open` outside a gesture is
 * a popup a browser silently blocks — and that the folder it was opened from
 * is still sitting there behind it.
 */
test('a document opens in a tab of its own, and the folder stays where it was', async () => {
  fs.writeFileSync(path.join(volume, 'tabbed.md'), '# In its own tab\n');

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="documents-in-new-tab"]');
  await expect(preference).toBeVisible();
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  await page.goto('/browse/Projects');
  // The row itself: the selection button beside it swallows a double click on
  // purpose, so a double click there would select the file and open nothing.
  const row = page.locator('[title="tabbed.md"]').first();
  await expect(row).toBeVisible();

  const [document] = await Promise.all([page.waitForEvent('popup'), row.dblclick()]);
  await document.waitForLoadState('domcontentloaded');

  expect(document.url()).toContain('/open/Projects/tabbed.md');
  await expect(document.locator('[data-test="preview-surface"]')).toBeVisible();
  await expect(document.getByText('tabbed.md')).toBeVisible();
  // Four tabs all reading "Explorer" would be four tabs nobody can tell apart.
  await expect(document).toHaveTitle('tabbed.md | Explorer');

  // The folder it was opened from never moved: that is the whole point of
  // opening elsewhere.
  await expect(page).toHaveURL(/\/browse\/Projects/);
  await expect(page.locator('[data-test="preview-surface"]')).toHaveCount(0);

  await document.close();
  await expect(page).toHaveURL(/\/browse\/Projects/);

  // Back off, so the tests after this one open documents the way they expect.
  await page.goto('/settings/user-preferences');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'false');
});

/**
 * What the second tab is allowed to be.
 *
 * Three things that are invisible when they are wrong. The tab must not be
 * able to reach back into the page that opened it. The beacon that ends an
 * editing session must actually arrive, with the cookie that says who sent it
 * — a beacon the browser drops, or one that arrives as nobody, leaves a
 * document marked as open for ever. And the address must be worth nothing to
 * somebody with no account: it is a URL, so it will be copied and pasted.
 */
test('the second tab is sealed, and its address needs an account', async ({ browser }) => {
  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="documents-in-new-tab"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  await page.goto('/browse/Projects');
  const row = page.locator('[title="tabbed.md"]').first();
  await expect(row).toBeVisible();
  const [document] = await Promise.all([page.waitForEvent('popup'), row.dblclick()]);
  await document.waitForLoadState('domcontentloaded');

  // `noopener`: nothing in the new tab can touch the one it came from.
  expect(await document.evaluate(() => window.opener)).toBeNull();

  // The transport a closing tab uses to end an editing session.
  //
  // Fired by hand, and at a different endpoint: only ONLYOFFICE sends one, no
  // Document Server runs here, and its routes are not even mounted without
  // one. What has to be true is not about ONLYOFFICE — it is that
  // `sendBeacon` leaves a page at all and arrives carrying the session cookie.
  // A beacon that arrived as nobody would be answered 401, and the editing
  // session it was meant to end would stay open until it timed out.
  //
  // So the same beacon is sent twice, from two places, and what separates the
  // answers is the cookie and nothing else.
  const beacon = () =>
    navigator.sendBeacon(
      '/api/favorites',
      new Blob([JSON.stringify({})], { type: 'application/json' })
    );

  const [fromTheTab] = await Promise.all([
    document.waitForResponse((response) => response.url().includes('/api/favorites')),
    document.evaluate(beacon),
  ]);
  // 400 and not 401: the server knew who was asking, and refused the body.
  expect(fromTheTab.status()).toBe(400);

  await document.close();

  // The same address, to somebody who was sent it and has no account.
  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const strangerPage = await stranger.newPage();
    await strangerPage.goto('/open/Projects/tabbed.md');
    await expect(strangerPage.locator('#login-identifier')).toBeVisible();
    await expect(strangerPage.locator('[data-test="preview-surface"]')).toHaveCount(0);
    expect(await strangerPage.locator('body').innerText()).not.toContain('In its own tab');

    // The same beacon, from a page with no session: answered as nobody. That
    // is the other half of the pair above — the cookie is what made the
    // difference, not the shape of the request.
    const [fromNobody] = await Promise.all([
      strangerPage.waitForResponse((response) => response.url().includes('/api/favorites')),
      strangerPage.evaluate(() =>
        navigator.sendBeacon(
          '/api/favorites',
          new Blob([JSON.stringify({})], { type: 'application/json' })
        )
      ),
    ]);
    expect(fromNobody.status()).toBe(401);
  } finally {
    await stranger.close();
  }

  await page.goto('/settings/user-preferences');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'false');
});

/**
 * The same, inside a share.
 *
 * A share is its own space — `share/<token>/…` rather than a volume — and the
 * preference is one decision for every kind of file, so it has to hold there
 * too. A document that opened over the folder everywhere except inside a share
 * would be exactly the surprise this feature exists to avoid.
 */
test('a document inside a share opens in a tab as well', async () => {
  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select tabbed.md' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create Share Link' }).click();
  const link = await dialog.locator('input[readonly]').first().inputValue();
  const token = link.split('/share/')[1];
  await page.keyboard.press('Escape');

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="documents-in-new-tab"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  // The share as the account that made it sees it: the same listing, the same
  // double click, in a space whose paths are not a volume's.
  await page.goto(`/browse/share/${token}`);
  const row = page.locator('[title="tabbed.md"]').first();
  await expect(row).toBeVisible();

  const [document] = await Promise.all([page.waitForEvent('popup'), row.dblclick()]);
  await document.waitForLoadState('domcontentloaded');

  // Under the share's own prefix: everything a visitor touches is `/share/<token>/…`.
  expect(document.url()).toContain(`/share/${token}/open/tabbed.md`);
  await expect(document.locator('[data-test="preview-surface"]')).toBeVisible();
  // Not an empty shell: the document itself came through the share.
  await expect(document.getByText('In its own tab')).toBeVisible();
  await document.close();

  await page.goto('/settings/user-preferences');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'false');
});

/**
 * Every save in the editor keeps what it replaced. From a right click, the
 * Versions panel lists those versions and puts an earlier one back — and what
 * the restore replaced is kept in turn, so restoring the wrong one loses
 * nothing. The content is checked on the disk, not only on screen.
 */
test('an earlier version of a file edited in the browser comes back from the Versions panel', async () => {
  const file = path.join(volume, 'minutes.txt');
  fs.writeFileSync(file, 'draft one');

  const saveInEditor = async (text) => {
    await page.goto('/editor/Projects/minutes.txt');
    const content = page.locator('.cm-content');
    await expect(content).toContainText('draft');
    await content.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(text);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe(text);
  };

  await saveInEditor('draft two');
  await saveInEditor('draft three');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select minutes.txt' }).click({ button: 'right' });
  await page.getByRole('button', { name: 'Versions', exact: true }).click();

  const panel = page.getByRole('dialog', { name: 'File versions' });
  await expect(panel).toContainText('minutes.txt');
  const rows = panel.locator('[data-test="version-row"]');
  await expect(rows).toHaveCount(2);

  // Newest first: the last one is the file as it was before the first save.
  await rows.last().getByRole('button', { name: 'Version actions' }).click();
  // Exactly: "Restore as a copy…" is in the same menu.
  await panel.getByRole('menuitem', { name: 'Restore', exact: true }).click();
  // Asked first.
  expect(fs.readFileSync(file, 'utf8')).toBe('draft three');
  await page.locator('[data-test="versions-confirm"]').click();

  await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe('draft one');
  await expect(page.getByText('Version restored')).toBeVisible();
  // What the restore replaced is a version now, beside the two there were.
  await expect(rows).toHaveCount(3);
});

/**
 * The two ends of the same fact: a file has versions.
 *
 * In the folder, a mark on the row says so and opens the history. In the
 * settings, one list holds every file in the installation that has one, which
 * is the only place the space they take can be seen and given back. Deleting
 * from there has to reach both — and leave the file itself alone.
 */
test('a file with versions is marked in the listing, and an administrator can clear it', async () => {
  // By the row's own selection control and not by its text: the list view
  // shortens a long name in the middle, so matching on the name is a test
  // that depends on how wide the column happens to be.
  const markFor = (name) =>
    page
      .locator('.group\\/item')
      .filter({ has: page.locator(`[aria-label="Select ${name}"]`) })
      .locator('[data-test="version-mark"]');

  await page.goto('/browse/Projects');
  await expect(markFor('minutes.txt')).toHaveText('3');
  await expect(markFor('report.txt')).toHaveCount(0);

  await markFor('minutes.txt').click();
  await expect(page.getByRole('dialog', { name: 'File versions' })).toContainText('minutes.txt');
  await page.keyboard.press('Escape');

  await page.goto('/settings/file-versions');
  const row = page.locator('[data-test="versions-row"]').filter({ hasText: 'minutes.txt' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('[data-test="versions-count"]')).toHaveText('3');

  await row.locator('[data-test="versions-expand"]').click();
  await expect(page.locator('[data-test="versions-version"]')).toHaveCount(3);

  await row.locator('[data-test="versions-delete-all"]').click();
  await page.locator('[data-test="versions-confirm"]').click();
  await expect(row).toHaveCount(0);

  await page.goto('/browse/Projects');
  await expect(markFor('minutes.txt')).toHaveCount(0);
  // The history went; the file is exactly what the restore put back.
  expect(fs.readFileSync(path.join(volume, 'minutes.txt'), 'utf8')).toBe('draft one');
});

/**
 * A new document named in the dialog, and the two things that can happen next.
 *
 * The chain is the point, and it is the chain that was broken: the menu creates
 * the document through one route, and what opens it is worked out from its type
 * by code the listing shares. "Create and open" asked the preview manager, which
 * has no plugin for a .txt, a .md or a .csv — so it answered false, in silence,
 * and a button that said it would open the document created it and stopped. No
 * unit test could see that: each half worked.
 *
 * The extension is the second half of the same screen: the drawer offered three
 * text types out of the fifty the text editor opens, so anything else had to be
 * created as a `.txt` and renamed in the listing. It is a field now, and what
 * the file will be called is said under it as it is typed.
 *
 * In a folder of its own so that nothing else in this journey has to know these
 * files exist.
 */
test('a new document takes the name and the extension it was given, and opens or does not', async () => {
  const folder = path.join(volume, 'new-documents');
  fs.mkdirSync(folder, { recursive: true });

  /**
   * Walk the menu to a type in the drawer and name the document — with an
   * extension of its own where one was asked for.
   */
  const nameADocument = async (type, name, extension) => {
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await page.getByRole('button', { name: 'New File', exact: true }).hover();
    await page.getByRole('menuitem', { name: type }).click();
    const field = page.getByLabel('Document name');
    await expect(field).toBeVisible();
    await field.fill(name);
    if (extension !== undefined) {
      await page.locator('[data-test="document-extension"]').fill(extension);
    }
  };

  await page.goto('/browse/Projects/new-documents');

  // A text file: the case that did nothing. Its editor is the only thing that
  // opens it, and that is where this has to land.
  await nameADocument('New text file', 'Shopping list');
  await page.locator('[data-test="create-and-open"]').click();

  await expect(page).toHaveURL(/\/editor\/Projects\/new-documents\/Shopping(%20| )list\.txt$/);
  await expect(page.locator('.cm-content')).toBeVisible();
  await page.locator('.cm-content').click();
  await page.keyboard.type('bread');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect
    .poll(() => fs.readFileSync(path.join(folder, 'Shopping list.txt'), 'utf8'))
    .toContain('bread');

  // Markdown, which has a preview as well as an editor: with the preference as
  // it comes, the preview is what opens — and something opens, which is the
  // whole of what was missing.
  await page.goto('/browse/Projects/new-documents');
  await nameADocument('New Markdown file', 'Readme');
  await page.locator('[data-test="create-and-open"]').click();

  await expect(page.locator('[data-test="preview-surface"]')).toBeVisible();
  await expect(page.locator('[data-test="preview-surface"]')).toContainText('Readme.md');
  await page.keyboard.press('Escape');

  // The other button, and an extension that is not on any menu: the document is
  // wanted in the folder, as a .json, and not on screen. The drawer used to
  // offer three text types out of the fifty the editor opens, so this is the
  // other forty-seven.
  await nameADocument('New text file', 'Figures', 'json');
  await expect(page.locator('[data-test="document-will-be-called"]')).toHaveText('Figures.json');
  await page.locator('[data-test="create-only"]').click();

  await expect(page).toHaveURL(/\/browse\/Projects\/new-documents$/);
  await expect(page.locator('[data-test="preview-surface"]')).toHaveCount(0);
  // By the row's own selection control: it is a button in the grid views and a
  // checkbox in the list, so the label is what both of them have.
  await expect(page.locator('[aria-label="Select Figures.json"]')).toBeVisible();
  expect(fs.existsSync(path.join(folder, 'Figures.json'))).toBe(true);

  // Emptied, the extension is a request of its own: a file with none, which is
  // the only way to ask for a `Dockerfile`.
  await nameADocument('New text file', 'Dockerfile', '');
  await page.locator('[data-test="create-only"]').click();
  await expect(page.locator('[aria-label="Select Dockerfile"]')).toBeVisible();
  expect(fs.existsSync(path.join(folder, 'Dockerfile'))).toBe(true);

  // And a chosen extension the editor opens is still opened by it.
  await nameADocument('New text file', 'Deploy', 'sh');
  await page.locator('[data-test="create-and-open"]').click();
  await expect(page).toHaveURL(/\/editor\/Projects\/new-documents\/Deploy\.sh$/);
  await expect(page.locator('.cm-content')).toBeVisible();

  // Nothing was written to any of them on the way in, so none of them has a
  // history — the one that was saved in the editor above has one version, from
  // the empty document it was.
  await page.goto('/browse/Projects/new-documents');
  const markFor = (name) =>
    page
      .locator('.group\\/item')
      .filter({ has: page.locator(`[aria-label="Select ${name}"]`) })
      .locator('[data-test="version-mark"]');

  await expect(markFor('Figures.json')).toHaveCount(0);
  await expect(markFor('Dockerfile')).toHaveCount(0);
  await expect(markFor('Deploy.sh')).toHaveCount(0);
  await expect(markFor('Readme.md')).toHaveCount(0);
  await expect(markFor('Shopping list.txt')).toHaveCount(1);
});

/**
 * Two background workers switched on from Settings rather than from the
 * environment, and the report of which optional tools are here (#9).
 *
 * Held in the real build against the real server because the parts are in
 * four places — the page, the store, the settings route and the feature
 * switches that start the workers — and each has its own tests; this is the
 * one that crosses all of them, including the reload that proves the server
 * kept the choice rather than the page remembering it.
 */
/**
 * Several files taken away without an archive (#487).
 *
 * The browsers that have a folder picker open a dialog belonging to the
 * operating system, which nothing here can answer — so the picker is taken away
 * and what runs is the other path, the one Firefox and Safari get: one download
 * per file, each named by the plan.
 *
 * The chain is what this is for. The menu asks the server to describe the
 * selection, that description is where the download is counted, and each part
 * then arrives as its own file — three pieces that the unit suites each prove
 * alone and that have to add up in a browser.
 */
/**
 * Two files, side by side, and one side taken over the other.
 *
 * What cannot be proved anywhere but in a browser is the part that makes this usable
 * rather than merely correct: that the differences can be walked without hunting for
 * them, that taking one across really changes the other file *on disk*, and that
 * what is written back is the file the reader was looking at.
 */
test('two files are compared, and one side is taken over the other', async () => {
  const before = ['first line', 'second line', 'third line', 'fourth line'].join('\n');
  const after = ['first line', 'SECOND line', 'third line', 'a new fourth', 'fifth line'].join(
    '\n'
  );
  fs.writeFileSync(path.join(volume, 'left.conf'), `${before}\n`);
  fs.writeFileSync(path.join(volume, 'right.conf'), `${after}\n`);

  await page.goto('/browse/Projects');
  await page.locator('[title="left.conf"]:not([role="tab"])').first().click();
  await page
    .locator('[title="right.conf"]:not([role="tab"])')
    .first()
    .click({ modifiers: ['Meta'] });
  await page.locator('[title="right.conf"]:not([role="tab"])').first().click({ button: 'right' });
  await page.getByText(/Compare 2 files/).click();

  await expect(page.locator('[data-test="compare"]')).toBeVisible();
  await expect(page.locator('[data-test="compare-names"]')).toHaveText('left.conf ↔ right.conf');
  // Two differences: the second line, and the tail where one file has a line more.
  await expect(page.locator('[data-test="compare-count"]')).toContainText('2');

  // Walked rather than hunted for, and the one being read is marked.
  await page.locator('[data-test="compare-next"]').click();
  await expect(page.locator('[data-current="true"]')).toHaveCount(1);
  await expect(page.locator('[data-current="true"]')).toContainText('SECOND line');
  await page.locator('[data-test="compare-next"]').click();
  await expect(page.locator('[data-current="true"]').first()).toContainText('fourth');

  // The part of the line that differs, marked inside it.
  await expect(page.locator('[data-test="compare-inline"]').first()).toBeVisible();

  /**
   * The bar stays one line.
   *
   * Everything in it used to be spelled out, and on a screen narrower than the words
   * it wrapped: the bar became two rows tall and pushed the comparison down. Measured
   * rather than described — a header taller than one row of controls is the defect.
   */
  const header = page.locator('[data-test="compare"] > header');
  expect((await header.boundingBox()).height).toBeLessThan(48);

  /**
   * Where the differences are, down the whole file, and one press from here to there.
   *
   * Out of the way until it is wanted — it comes out when the pointer nears the
   * right-hand edge — so it is pinned here, which is what a reader who wants it there
   * does, and is the only way a journey can rely on it being there.
   */
  await expect(page.locator('[data-test="compare-map"]')).toHaveCount(0);
  await page.locator('[data-test="compare-map-pin"]').click();
  await expect(page.locator('[data-test="compare-map-mark-1"]')).toBeVisible();
  await page.locator('[data-test="compare-map-mark-1"]').click();
  await expect(page.locator('[data-current="true"]').first()).toContainText('fourth');

  // In the colours the panes use, one band per side. Both of these differences are lines
  // the two files each have and wrote differently, so all four bands are amber; a
  // difference only one side has is a colour and a gap, which the long comparison below
  // is built to show.
  const tintsOf = (mark) =>
    page
      .locator(`[data-test="compare-map-mark-${mark}"] span`)
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-tint')));
  expect(await tintsOf(0)).toEqual(['both', 'both']);
  expect(await tintsOf(1)).toEqual(['both', 'both']);

  // And the two sides the other way round, address and all.
  await page.locator('[data-test="compare-swap-0"]').click();
  await expect(page.locator('[data-test="compare-names"]')).toHaveText('right.conf ↔ left.conf');
  await expect(page).toHaveURL(/paths=Projects.right\.conf&paths=Projects.left\.conf/);
  await page.locator('[data-test="compare-swap-0"]').click();
  await expect(page.locator('[data-test="compare-names"]')).toHaveText('left.conf ↔ right.conf');

  // Back to the first difference, and taken from left to right.
  await page.locator('[data-test="compare-next"]').click();
  await expect(page.locator('[data-current="true"]')).toContainText('SECOND line');
  await page.locator('[data-test="compare-copy-forward-0"]').click();
  await page.locator('[data-test="compare-save-1"]').click();

  // On disk, and only that line: the rest of the file is untouched — including the
  // newline it ended with, which a comparison that rewrote every line ending would
  // have turned into a change on every line of the file.
  await expect
    .poll(() => onDisk('right.conf'), { timeout: 15_000 })
    .toBe(
      `${['first line', 'second line', 'third line', 'a new fourth', 'fifth line'].join('\n')}\n`
    );

  // And the comparison now says one difference, not two.
  await expect(page.locator('[data-test="compare-count"]')).toContainText('1');

  /**
   * Looking for something, and putting something else in its place — in one side only,
   * which is the question people actually ask.
   */
  await page.locator('[data-test="compare-search-toggle"]').click();
  await page.locator('[data-test="compare-search-query"]').fill('third line');
  await expect(page.locator('[data-test="compare-search-count"]')).toHaveAttribute(
    'data-count',
    '2'
  );
  await page.locator('[data-test="compare-search-scope"]').selectOption('1');
  await expect(page.locator('[data-test="compare-search-count"]')).toHaveAttribute(
    'data-count',
    '1'
  );
  await page.locator('[data-test="compare-search-replacement"]').fill('THIRD LINE');
  await page.locator('[data-test="compare-replace-all"]').click();
  await page.locator('[data-test="compare-save-1"]').click();
  await expect.poll(() => onDisk('right.conf'), { timeout: 15_000 }).toContain('THIRD LINE');
  // Only the side it was told to: the left is as it was.
  expect(onDisk('left.conf')).toContain('third line');
  await page.locator('[data-test="compare-search-toggle"]').click();

  /**
   * The lines can be selected and copied.
   *
   * Which is the first thing anybody does with two files side by side, and it did
   * nothing at all: the window turns `user-select` off on the body so a file list
   * behaves like a file list, and hands it back only to fields, the editor, a terminal
   * and prose — none of which these panes are. Nothing but a browser can see it, and
   * nothing but the selection itself can prove it.
   */
  const lineOf = (side, text) =>
    page
      .locator('[data-test="compare-row"]')
      .filter({ hasText: text })
      .first()
      .locator(`[data-cell="${side}"] span`)
      .nth(1);

  const dragged = lineOf(0, 'first line');
  // Dragged across, which is the gesture: a triple-click is no proof at all, because
  // Chrome fills the selection object from one even where `user-select` says none.
  const box = await dragged.boundingBox();
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  const picked = await page.evaluate(() => window.getSelection().toString());
  expect(picked).toContain('first line');
  // And the gutter still says no, so a block copied out of a pane carries the lines
  // without the numbers in front of them.
  expect(
    await dragged.evaluate((node) => ({
      text: getComputedStyle(node).userSelect,
      gutter: getComputedStyle(node.parentElement.firstElementChild).userSelect,
    }))
  ).toEqual({ text: 'text', gutter: 'none' });

  /**
   * A line added by hand, with the key that adds it.
   *
   * The field used to arrive unfocused — the click that opened it landed on the text it
   * replaced — so what this proves is the whole chain: a double-click hands over the
   * keyboard, Enter breaks the line, what is typed into the line that break made goes
   * to disk.
   */
  await lineOf(1, 'fifth line').dblclick();
  await page.keyboard.press('Enter');
  await page.keyboard.type('sixth line');
  await page.locator('[data-test="compare-save-1"]').click();
  await expect
    .poll(() => onDisk('right.conf'), { timeout: 15_000 })
    .toContain('fifth line\nsixth line');

  // And removed again from the button beside the line being edited.
  await lineOf(1, 'sixth line').dblclick();
  await page.locator('[data-test="compare-delete-1"]').click();
  await page.locator('[data-test="compare-save-1"]').click();
  await expect.poll(() => onDisk('right.conf'), { timeout: 15_000 }).not.toContain('sixth line');

  /**
   * Three files, aligned on the middle one — the only arrangement that answers "who
   * changed what", which is what a comparison is for when two people have both
   * edited a common version.
   */
  fs.writeFileSync(path.join(volume, 'base.conf'), `${before}\n`);
  await page.goto('/browse/Projects');
  await page.locator('[title="left.conf"]:not([role="tab"])').first().click();
  await page
    .locator('[title="base.conf"]:not([role="tab"])')
    .first()
    .click({ modifiers: ['Meta'] });
  await page
    .locator('[title="right.conf"]:not([role="tab"])')
    .first()
    .click({ modifiers: ['Meta'] });
  await page.locator('[title="base.conf"]:not([role="tab"])').first().click({ button: 'right' });
  await page.getByText(/Compare 3 files/).click();

  await expect(page.locator('[data-test="compare"]')).toBeVisible();
  await expect(page.locator('[data-test="compare-names"]')).toContainText('base.conf');
  // Three columns, and a copy between neighbours in each direction.
  await expect(page.locator('[data-test="compare-copy-forward-1"]')).toBeVisible();
  await expect(page.locator('[data-test="compare-copy-forward-2"]')).toHaveCount(0);
});

/**
 * Where the reader is in a long comparison, said twice over.
 *
 * Two things were wrong, and only a browser lays a scrollbar out at all, so only a
 * browser could say so. The map of the differences was laid over the right-hand edge of
 * the scrolling box, which is exactly where a scrollbar is drawn — and this platform
 * draws its scrollbars *over* the content and fades them out when nothing is moving, so
 * even uncovered there was nothing to see. Measured here: the scrollbar reserves no
 * width at all. Which is why the lane has to say where the reader is itself, and be on
 * screen the whole time while it does.
 *
 * Short of four hundred lines on purpose: past that the comparison folds the identical
 * parts away by itself, and a screen with eight rows on it has nothing to scroll.
 */
test('a long comparison shows where the reader is, and the scrollbar is not covered', async () => {
  const lines = (changed) =>
    Array.from({ length: 300 }, (_, index) =>
      index === 4 && changed ? 'CHANGED near the top' : `line ${index}`
    ).join('\n');
  fs.writeFileSync(path.join(volume, 'long-a.conf'), `${lines(false)}\n`);
  // One line the other file simply does not have, so the map has a one-sided difference
  // to colour as well as a rewritten one.
  fs.writeFileSync(path.join(volume, 'long-b.conf'), `${lines(true)}\nonly here\n`);

  await page.goto('/compare?paths=Projects%2Flong-a.conf&paths=Projects%2Flong-b.conf');
  await expect(page.locator('[data-test="compare-rows"]')).toBeVisible();

  /**
   * Out of the way until the pointer comes near the right-hand edge — and then it
   * stays, which is what it is out for.
   *
   * It did not: the map is drawn over the text, so the pointer moving onto it left the
   * text, the map was taken off screen, the pointer was back over the text, and the map
   * came back. It flickered, and a mark on it could not be pressed. Only a real pointer
   * crossing a real boundary shows that, so the mouse is walked across it here and a
   * mark is pressed at the end of the walk.
   */
  // The toasts belong to the window now rather than to the browser layout, so
  // they are over a comparison too — and they stack up the right-hand side,
  // which is where the map's own edge is. Cleared first: what is being measured
  // is the map, not whether something transient is in front of it.
  const toasts = page.locator('[data-test="toast-close"]');
  for (let left = await toasts.count(); left > 0; left -= 1) {
    await toasts.first().click();
  }
  await expect(toasts).toHaveCount(0);

  const surface = await page.locator('[data-test="compare-rows"]').boundingBox();
  const middle = surface.y + surface.height / 2;
  await expect(page.locator('[data-test="compare-map"]')).toHaveCount(0);

  await page.mouse.move(surface.x + surface.width - 30, middle);
  await expect(page.locator('[data-test="compare-map"]')).toBeVisible();

  // Onto the lane itself, and across it, which is where it used to blink out.
  const lane = await page.locator('[data-test="compare-map"]').boundingBox();
  await page.mouse.move(lane.x + lane.width / 2, middle, { steps: 6 });
  await expect(page.locator('[data-test="compare-map"]')).toBeVisible();
  await page.mouse.move(lane.x + lane.width / 2, lane.y + lane.height * 0.7, { steps: 6 });
  await expect(page.locator('[data-test="compare-map"]')).toBeVisible();

  // And a mark on it can be pressed, which is the whole point of it staying.
  await page.locator('[data-test="compare-map-mark-1"]').click();
  await expect(page.locator('[data-current="true"]').first()).toContainText('only here');

  // Pinned for the rest of this journey, which is what a reader who wants it there does.
  await page.locator('[data-test="compare-map-pin"]').click();
  await expect(page.locator('[data-test="compare-map"]')).toBeVisible();

  const box = page.locator('[data-test="compare-rows"]');
  const measured = await page.evaluate(() => {
    const rows = document.querySelector('[data-test="compare-rows"]');
    const lane = document.querySelector('[data-test="compare-map"]');
    return {
      scrollable: rows.scrollHeight - rows.clientHeight,
      scrollbar: rows.offsetWidth - rows.clientWidth,
      clear: rows.getBoundingClientRect().right - lane.getBoundingClientRect().right,
      laneWidth: lane.getBoundingClientRect().width,
    };
  });

  // There is something to scroll, the platform drew a scrollbar for it, and the lane
  // stops before that scrollbar rather than sitting on top of it.
  expect(measured.scrollable).toBeGreaterThan(0);
  // Whatever the platform gave its own scrollbar, the lane stops before it rather than
  // sitting on top of it. Here it gave nothing: this browser draws scrollbars over the
  // content, which is the whole reason the lane has to say the same thing itself.
  expect(measured.scrollbar).toBe(0);
  expect(measured.clear).toBeGreaterThanOrEqual(measured.scrollbar - 1);
  // And the lane is on screen the whole time, which an overlay scrollbar is not.
  expect(measured.laneWidth).toBeGreaterThan(0);

  // And the map says the thing a scrollbar cannot: it shows the whole file, so the
  // reader's place is in the same picture as the differences.
  const viewTop = async () =>
    parseFloat(
      await page.locator('[data-test="compare-map-view"]').evaluate((node) => node.style.top)
    );
  /**
   * Near the top rather than exactly at it, and let the box come to rest before telling it where to be.
   *
   * Pressing a mark above set a smooth scroll going, and it is still running when the
   * walk across the lane and these measurements are done — the box was seen moving from
   * 22 px to 67 px over two frames here. A position forced into a box while an animation
   * runs is not kept: forced to 0, it was back at 35 px two frames later, and the lane
   * then says where the reader really is, which is not the top. So the animation is
   * waited out — three frames at the same number — and only then is the box told where
   * to be. What is being measured is the lane, not whether a scroll can be interrupted.
   */
  const atRest = () =>
    box.evaluate(
      (node) =>
        new Promise((resolve) => {
          let last = node.scrollTop;
          let still = 0;
          let frames = 0;
          const look = () => {
            still = node.scrollTop === last ? still + 1 : 0;
            last = node.scrollTop;
            frames += 1;
            // Capped: a box that never settles is a fault of its own, and the
            // assertion below is the one that should say so.
            if (still >= 3 || frames > 180) resolve(last);
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        })
    );

  await atRest();
  await box.evaluate((node) => {
    node.scrollTop = 0;
  });
  await expect.poll(viewTop).toBeLessThan(2);

  await box.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect.poll(viewTop).toBeGreaterThan(50);

  /**
   * Pressed down the lane, the file goes there. Near the bottom, where a file whose one
   * difference is near the top has nothing but empty lane — a mark is a difference to
   * go to, and has its own answer.
   */
  const pinnedLane = await page.locator('[data-test="compare-map"]').boundingBox();
  await page.mouse.click(
    pinnedLane.x + pinnedLane.width / 2,
    pinnedLane.y + pinnedLane.height * 0.25
  );
  await expect
    .poll(async () => {
      const where = await box.evaluate((node) => node.scrollTop / node.scrollHeight);
      return where > 0.15 && where < 0.3;
    })
    .toBe(true);

  /**
   * And the colours say which side has what, which a map of identical amber marks could
   * not: the rewritten line is amber on both sides, the line only one file has is a
   * colour and a gap.
   */
  const bands = (mark) =>
    page
      .locator(`[data-test="compare-map-mark-${mark}"] span`)
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-tint')));
  expect(await bands(0)).toEqual(['both', 'both']);
  expect(await bands(1)).toEqual(['none', 'new']);

  // Left where it was found: these journeys share one window, and a tab still pointing
  // at a comparison is the state the next one would start from.
  await page.goto('/browse/Projects');
});

/**
 * A comparison in a tab: named after what it compares, and not read again.
 *
 * The screen is a page, and a page is unmounted the moment another tab comes forward —
 * so a glance at another tab read both files again and lost the reader's place. Worse:
 * lines taken across and not yet saved exist nowhere but that screen. Held with both
 * files held back, so the only way anything can be on screen is that the tab had it.
 */
test('a comparison tab keeps what it was in the middle of, and says what it is', async () => {
  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  const strip = page.locator('[data-test="tab-strip"]');
  try {
    await page.goto('/browse/Projects');
    await page.locator('[title="left.conf"]:not([role="tab"])').first().click();
    await page
      .locator('[title="right.conf"]:not([role="tab"])')
      .first()
      .click({ modifiers: ['Meta'] });
    await page.locator('[title="right.conf"]:not([role="tab"])').first().click({ button: 'right' });
    await page.getByText(/Compare 2 files/).click();
    await expect(page.locator('[data-test="compare"]')).toBeVisible();

    // The tab says what it is comparing: three comparisons open would otherwise be
    // three tabs all reading "Compare".
    await expect(strip.locator('[role="tab"][title="left.conf ↔ right.conf"]')).toHaveCount(1);

    // A line taken across, not saved.
    await page.locator('[data-test="compare-next"]').click();
    await page.locator('[data-test="compare-copy-forward-0"]').click();
    await expect(page.locator('[data-test="compare-save-1"]')).toBeEnabled();

    // Another tab in front, and back again — with both files refused.
    await page.route('**/api/editor?**', (request) => request.abort());
    await strip.locator('[data-test="tab"]').first().getByRole('tab').click();
    await expect(page).not.toHaveURL(/\/compare/);
    await strip.locator('[role="tab"][title="left.conf ↔ right.conf"]').click();
    await expect(page).toHaveURL(/\/compare/);

    // Read nothing, and still holding the line that was taken across.
    await expect(page.locator('[data-test="compare-rows"]')).toBeVisible();
    await expect(page.locator('[data-test="compare-loading"]')).toHaveCount(0);
    await expect(page.locator('[data-test="compare-save-1"]')).toBeEnabled();
    await page.unroute('**/api/editor?**');

    /**
     * And all of that again once the sides have been swapped over.
     *
     * A swap rewrites the screen's own address, and the address was spelled two ways:
     * `URLSearchParams` writes the slash in `Projects/left.conf` as `%2F` and the router
     * does not. So every piece of the window that matches an address by name missed
     * after a swap — the tab was held under a name nothing kept it under, and the
     * landing dropped the flag a screen's own cross closes a tab by, which is how the
     * cross came to push the volumes over the comparison instead of closing it. Nothing
     * but a browser has a real router to spell it.
     */
    await page.locator('[data-test="compare-swap-0"]').click();
    await expect(strip.locator('[role="tab"][title="right.conf ↔ left.conf"]')).toHaveCount(1);

    // Still held, under the swapped address, with both files refused again.
    await page.route('**/api/editor?**', (request) => request.abort());
    await strip.locator('[data-test="tab"]').first().getByRole('tab').click();
    await expect(page).not.toHaveURL(/\/compare/);
    await strip.locator('[role="tab"][title="right.conf ↔ left.conf"]').click();
    await expect(page.locator('[data-test="compare-rows"]')).toBeVisible();
    await expect(page.locator('[data-test="compare-loading"]')).toHaveCount(0);
    // right.conf is on the left now, and it is still the side that was changed.
    await expect(page.locator('[data-test="compare-save-0"]')).toBeEnabled();
    await page.unroute('**/api/editor?**');

    /**
     * And the cross closes the tab — after asking, because a line was taken across and
     * not saved. Closing is the one gesture that really loses those lines, so the tab
     * has a question to put first.
     *
     * Asked in the application's own dialog, which is the point: `window.confirm` put
     * the server's address and port at the top of a question about somebody's file,
     * and stopped the page until it was dismissed. Nothing but a browser can tell the
     * two apart, so the browser is asked to record every box of its own that opens —
     * and the assertion is that none did.
     */
    const browserBoxes = [];
    const watchForBoxes = (dialog) => {
      browserBoxes.push(dialog.message());
      return dialog.dismiss();
    };
    page.on('dialog', watchForBoxes);
    const before = await strip.locator('[data-test="tab"]').count();
    await page.locator('[data-test="compare-close"]').click();
    await expect(page.locator('[data-test="ask-confirm"]')).toBeVisible();

    // Called off, and the tab is still there with its lines in it.
    await page.locator('[data-test="ask-cancel"]').click();
    await expect(page.locator('[data-test="ask-confirm"]')).toHaveCount(0);
    await expect(strip.locator('[data-test="tab"]')).toHaveCount(before);
    await expect(page.locator('[data-test="compare-save-0"]')).toBeEnabled();

    // Asked again, agreed to: two tabs before, one after — and not a third.
    await page.locator('[data-test="compare-close"]').click();
    await page.locator('[data-test="ask-confirm"]').click();
    await expect(strip.locator('[data-test="tab"]')).toHaveCount(before - 1);
    expect(browserBoxes).toEqual([]);
    // Let go of, for the reason given where the editor's cross is pressed: a listener
    // left attached answers `beforeunload` for every navigation that follows.
    page.off('dialog', watchForBoxes);
    await expect(strip.locator('[role="tab"][title="right.conf ↔ left.conf"]')).toHaveCount(0);
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

test('several files download one by one, without a zip', async () => {
  fs.writeFileSync(path.join(volume, 'premier.txt'), 'un');
  fs.writeFileSync(path.join(volume, 'second.txt'), 'deux');

  await page.goto('/browse/Projects');
  await page.evaluate(() => {
    delete window.showDirectoryPicker;
  });

  await page.getByRole('button', { name: 'Select premier.txt' }).click();
  await page.getByRole('button', { name: 'Select second.txt' }).click();
  await page.getByRole('button', { name: 'Select second.txt' }).click({ button: 'right' });

  const downloads = [];
  page.on('download', (download) => downloads.push(download));
  await page.getByRole('button', { name: 'Download as separate files' }).click();

  await expect.poll(() => downloads.length).toBe(2);
  expect(downloads.map((download) => download.suggestedFilename()).sort()).toEqual([
    'premier.txt',
    'second.txt',
  ]);
});

/**
 * Tabs: the switch that turns them on, and two places open at once.
 *
 * Off is the default and it has to be invisible — nothing above the toolbar, no
 * strip, the application somebody has always used. On, the two things worth
 * proving in a browser are that a tab keeps the folder it was on while another is
 * in front, and that the middle button opens a folder behind without taking the
 * reader anywhere, which is the gesture that makes tabs worth having.
 *
 * The preference is put back at the end: the rest of this journey shares one page,
 * and a strip left on screen would be measuring a different application.
 */
/**
 * A shell in a tab of its own: named for where it is, and given the whole tab.
 *
 * Three of them open were three tabs all reading "Terminal", which is no more useful
 * than three reading "Compare" — and the sidebar beside a shell answered nothing but
 * "leave the shell", which reads as "go to that folder" and is easy to confuse with a
 * `cd` a keystroke away. Both are about what is drawn, so both need a browser.
 */
test('a terminal in its own tab is named for its folder and takes the whole tab', async () => {
  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  const strip = page.locator('[data-test="tab-strip"]');
  try {
    await page.goto('/browse/Projects');
    await expect(page.locator('[data-test="browser-aside"]')).toBeVisible();

    // The gesture that asks for a shell in a tab rather than in the drawer. It opens
    // behind, as every tab opened this way does, so the folder stays in front.
    const before = await strip.locator('[data-test="tab"]').count();
    await page.getByRole('button', { name: 'Terminal', exact: true }).click({ button: 'middle' });
    await expect(strip.locator('[data-test="tab"]')).toHaveCount(before + 1);
    await expect(page).toHaveURL(/\/browse\/Projects$/);

    // Named for the folder its shell is in, not for what it is. Told apart from the
    // folder tab of the same name by what it is, which is what the icon is for.
    const shell = strip.locator('[data-test="tab"][data-kind="terminal"]');
    await expect(shell.getByRole('tab')).toHaveAttribute('title', 'Projects');
    await expect(strip.locator('[role="tab"][title="Terminal"]')).toHaveCount(0);

    await shell.getByRole('tab').click();
    await expect(page).toHaveURL(/\/terminal\/Projects$/);

    // And it has the tab to itself: no sidebar beside it.
    await expect(page.locator('[data-test="browser-aside"]')).toHaveCount(0);

    // The strip still leads out, and the sidebar is back where it belongs.
    await strip.locator('[data-test="tab"]').first().getByRole('tab').click();
    await expect(page).toHaveURL(/\/browse\/Projects$/);
    await expect(page.locator('[data-test="browser-aside"]')).toBeVisible();
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

test('tabs keep two folders open, and the middle button opens one behind', async () => {
  fs.mkdirSync(path.join(volume, 'Alpha'), { recursive: true });
  fs.mkdirSync(path.join(volume, 'Beta'), { recursive: true });
  // A third name, so the row of tabs can be read: four tabs all called the same
  // thing make every order of them look alike, and an assertion about the order
  // that cannot fail is worse than none.
  fs.mkdirSync(path.join(volume, 'Gamma'), { recursive: true });
  // A name nothing else in this journey is on, so "two tabs called this" means
  // the copy rather than whatever was already open.
  fs.mkdirSync(path.join(volume, 'Twin'), { recursive: true });
  // A folder with more in it than fits on a screen, so a tab can be somewhere in
  // the middle of it and be asked whether it came back there.
  fs.mkdirSync(path.join(volume, 'Many'), { recursive: true });
  for (let file = 1; file <= 160; file += 1) {
    fs.writeFileSync(path.join(volume, 'Many', `file-${String(file).padStart(3, '0')}.txt`), 'x');
  }
  // And one far longer than the listing draws at once. A hundred and sixty rows
  // are all on the page the moment it renders; twelve hundred are not, and a list
  // that is not yet as tall as it will be is a list the browser cannot scroll
  // down — which is where the place a tab remembered quietly became the top.
  fs.mkdirSync(path.join(volume, 'Deep'), { recursive: true });
  for (let file = 1; file <= 1200; file += 1) {
    fs.writeFileSync(path.join(volume, 'Deep', `row-${String(file).padStart(4, '0')}.txt`), 'x');
  }
  // A second text file, read rather than typed into: where the reader was in it
  // is what a tab has to hold even when nothing was changed.
  fs.writeFileSync(
    path.join(volume, 'plain.txt'),
    Array.from({ length: 400 }, (_, line) => `line ${line + 1} of a file worth scrolling`).join(
      '\n'
    )
  );
  fs.writeFileSync(path.join(volume, 'Alpha', 'alpha.txt'), 'a');
  fs.writeFileSync(path.join(volume, 'Beta', 'beta.txt'), 'b');
  // A text file, which goes to the editor rather than the preview: the cross of
  // one and the cross of the other have to mean the same thing. Long enough to
  // scroll, because where the reader was in it is half of what a tab holds.
  fs.writeFileSync(
    path.join(volume, 'tabbed.txt'),
    Array.from({ length: 400 }, (_, line) => `line ${line + 1} of a file worth scrolling`).join(
      '\n'
    )
  );

  const strip = page.locator('[data-test="tab-strip"]');
  const tabs = strip.locator('[data-test="tab"]');

  // Off: not a node of it anywhere.
  await page.goto('/browse/Projects');
  await expect(strip).toHaveCount(0);

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await expect(preference).toBeVisible();
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  await page.goto('/browse/Projects/Alpha');
  await expect(strip).toBeVisible();
  await expect(tabs).toHaveCount(1);
  await expect(page.locator('[title="alpha.txt"]').first()).toBeVisible();

  // A second tab, taken to the other folder.
  await strip.locator('[data-test="tab-new"]').click();
  await expect(tabs).toHaveCount(2);
  await page.goto('/browse/Projects/Beta');
  await expect(page.locator('[title="beta.txt"]').first()).toBeVisible();

  // Back to the first: it is still on the folder it was on, and so is the address.
  await tabs.first().getByRole('tab').click();
  await expect(page.locator('[title="alpha.txt"]').first()).toBeVisible();
  await expect(page).toHaveURL(/\/browse\/Projects\/Alpha$/);

  // The middle button on a folder opens it behind, and leaves the reader put.
  //
  // `:not([role="tab"])` is not decoration: a tab carries the name of what it
  // holds as its own title, so `[title="Beta"]` matched the *tab* on Beta before
  // it matched the folder — and the middle button on a tab closes it, which is
  // how this test spent three runs closing the tab it meant to open.
  await page.goto('/browse/Projects');
  await expect(tabs).toHaveCount(2);
  await page.locator('[title="Beta"]:not([role="tab"])').first().click({ button: 'middle' });
  await expect(tabs).toHaveCount(3);
  await expect(page).toHaveURL(/\/browse\/Projects$/);

  // The cross closes one, and the last one has none to close with.
  await tabs.last().locator('[data-test="tab-close"]').click();
  await expect(tabs).toHaveCount(2);

  /**
   * A document opens in a tab of this application, not of the browser.
   *
   * `documentsOpenInNewTab` is already on by this point in the journey, and with
   * tabs on it means one of ours: a tab beside the folder it came from, in the
   * window that still holds the clipboard and the transfers. The address is left
   * loose between `/open` and `/editor` on purpose — which of the two a markdown
   * file goes to is another preference's business, and this is about the tab.
   */
  // Turned on here rather than relied on from an earlier test: what another test
  // left behind is not a state this one should be built on, and the first version
  // of this was — it found the preference off and opened nothing.
  await page.goto('/settings/user-preferences');
  const inNewTab = page.locator('[data-test="documents-in-new-tab"]');
  if ((await inNewTab.getAttribute('aria-checked')) !== 'true') {
    await inNewTab.click();
    await page.getByRole('button', { name: 'Save' }).click();
  }
  await expect(inNewTab).toHaveAttribute('aria-checked', 'true');

  // Counted absolutely, from the two left above: a count read straight after a
  // navigation is read before the strip has drawn, and `before + 1` then asks for
  // one tab where there are two.
  const document = () => page.locator('[title="tabbed.md"]:not([role="tab"])').first();
  await page.goto('/browse/Projects');
  await expect(tabs).toHaveCount(2);
  // A double click, because on a desktop a single one selects.
  await document().dblclick();
  await expect(tabs).toHaveCount(3);
  await expect(page).toHaveURL(/\/(open|editor)\/Projects\/tabbed\.md$/);
  await expect(strip.locator('[data-test="tab"][data-active="true"]')).toContainText('tabbed.md');

  /**
   * And it goes on existing while another tab is in front.
   *
   * Stamped on the node itself, because from the outside a document that was kept
   * and one that was built again look exactly alike — and that difference is the
   * whole of it: a rebuilt ONLYOFFICE document is a new connection to the Document
   * Server, without the cursor, the undo history or the other people editing it.
   * The page used to mount the surface itself, so it was built with the page and
   * thrown away with it, every single time a tab came forward.
   */
  const documentTab = strip.locator('[role="tab"][title="tabbed.md"]');
  const surface = page.locator('[data-test="preview-surface"]');
  await expect(surface).toHaveCount(1);
  await surface.evaluate((node) => {
    node.dataset.kept = 'yes';
  });

  await tabs.first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects$/);
  // Out of sight, and still in the page: hidden rather than removed, and the very
  // node that was stamped.
  await expect(surface).toBeHidden();
  await expect(page.locator('[data-test="preview-surface"][data-kept="yes"]')).toHaveCount(1);

  await documentTab.click();
  await expect(page).toHaveURL(/\/(open|editor)\/Projects\/tabbed\.md$/);
  await expect(surface).toBeVisible();
  await expect(surface).toHaveAttribute('data-kept', 'yes');

  /**
   * And several documents, each kept alive in its own tab.
   *
   * The question this answers is whether more than one stays in memory at once:
   * every surface on the page is stamped, the tabs are crossed four times, and
   * every stamp is still there afterwards. A rebuilt document comes back without
   * its stamp — and an office document comes back without its connection to the
   * Document Server, its cursor and its undo history.
   */
  fs.writeFileSync(path.join(volume, 'kept-one.md'), '# Kept one\n');
  fs.writeFileSync(path.join(volume, 'kept-two.md'), '# Kept two\n');

  for (const name of ['kept-one.md', 'kept-two.md']) {
    await tabs.first().getByRole('tab').click();
    await expect(page).toHaveURL(/\/browse\/Projects$/);
    await page.locator(`[title="${name}"]:not([role="tab"])`).first().dblclick();
    await expect(page).toHaveURL(new RegExp(`/open/Projects/${name.replace('.', '\\.')}$`));
  }

  /**
   * Stamped on each viewer, not on the surface around it and not on everything
   * inside it.
   *
   * A mark on the surface survives a viewer torn down underneath it — the surface
   * is the page's, the viewer is the plugin's. Marking every node inside went too
   * far the other way and failed in CI for a markdown preview that had merely
   * finished drawing itself: a viewer is free to re-render its own contents.
   *
   * So the viewer's own root is marked, and what this says is exactly that: two
   * viewers were alive at once and both of them are still the ones that were
   * there. It does not say a document was never *re-opened* — measured, and it is
   * not: the same plugin with another document updates the component it has
   * rather than building a new one, which is why the page's own guard and the
   * manager's are each held to that in their own suites.
   */
  const kept = await page.evaluate(() => {
    const roots = [
      ...document.querySelectorAll('[data-test="preview-surface"] main > div:last-of-type > *'),
    ];
    roots.forEach((node, index) => {
      node.dataset.inside = `k${index}`;
    });
    return roots.length;
  });
  expect(kept).toBeGreaterThan(1);
  expect(
    await page.evaluate(() => document.querySelectorAll('[data-test="preview-surface"]').length)
  ).toBeGreaterThan(1);

  const documentTabs = strip.locator('[role="tab"][title$=".md"]');
  for (let crossing = 0; crossing < 2; crossing += 1) {
    await documentTabs.first().click();
    await documentTabs.last().click();
  }

  // The same viewers, still the ones that were there.
  await expect
    .poll(() =>
      page.evaluate(
        () => document.querySelectorAll('[data-test="preview-surface"] [data-inside]').length
      )
    )
    .toBe(kept);

  /**
   * One rule for opening in a tab: command, or control, with the gesture that
   * opens. On a row that is the double click — the single one selects, and with
   * that modifier it adds to the selection, which is worth more than a tab.
   *
   * A favourite and a volume take the same modifier on their single click, which
   * is the gesture that opens *them*; `FavMenu.spec.js` holds that wiring, since
   * making a favourite here would be a journey of its own.
   */
  await tabs.first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects$/);
  const openedTabs = await tabs.count();

  await page
    .locator('[title="Alpha"]:not([role="tab"])')
    .first()
    .dblclick({ modifiers: ['ControlOrMeta'] });

  await expect(tabs).toHaveCount(openedTabs + 1);
  // Behind: the reader is still in the folder they were reading.
  await expect(page).toHaveURL(/\/browse\/Projects$/);

  // And the row put back as the rest of this journey found it: the counts below
  // are absolute, on purpose, so tabs left behind here would be counted there.
  for (const name of ['kept-one.md', 'kept-two.md', 'Alpha']) {
    await tabs
      .filter({ has: page.locator(`[role="tab"][title="${name}"]`) })
      .first()
      .locator('[data-test="tab-close"]')
      .click();
  }
  await expect(tabs).toHaveCount(3);

  // And the middle button does the same for a file, behind: a document is a place
  // like a folder is, which is the whole point of a tab being an address.
  await page.goto('/browse/Projects');
  await expect(tabs).toHaveCount(3);
  await document().click({ button: 'middle' });
  await expect(tabs).toHaveCount(4);
  await expect(page).toHaveURL(/\/browse\/Projects$/);

  /**
   * And it is ready before the reader gets there.
   *
   * A tab opened behind used to be an address and nothing else: the router draws
   * one page, so the document was read, the viewer built and — for ONLYOFFICE —
   * a document server reached only once the tab was brought forward. Seconds of
   * blank panel, after deliberately opening the tab in advance so as not to wait.
   *
   * The viewer is drawn by the host, which holds one surface per tab and is mounted
   * once, so the proof is that a surface appears while the reader is still looking
   * at the folder. Counted before and after, because "some hidden surface exists"
   * is true of every document tab opened earlier in this journey — an assertion that
   * cannot fail, which is how the first version of this passed while the feature
   * reached none of the gestures anybody uses.
   */
  // An image, which every installation previews — markdown may open in the editor
  // for this account, and then there is no viewer to look for.
  fs.writeFileSync(
    path.join(volume, 'warm.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64'
    )
  );
  await page.goto('/browse/Projects');
  await page.locator('[title="warm.png"]:not([role="tab"])').first().click({ button: 'middle' });
  await expect(tabs).toHaveCount(5);

  // A viewer for *that* tab, named by its own id: this page is reopened often
  // enough that "some hidden viewer exists" is true whatever happens, and the tabs
  // restored with the window are being got ready at the same moment.
  const warmedTabId = await strip.locator('[data-test="tab"]').last().getAttribute('data-id');
  expect(
    await strip.locator('[data-test="tab"]').last().getByRole('tab').getAttribute('title')
  ).toBe('warm.png');
  await expect
    .poll(async () =>
      page.evaluate(
        (id) =>
          Boolean(
            document
              .querySelector(`[data-tab="${id}"]`)
              ?.querySelector('[data-test="preview-surface"]')
          ),
        warmedTabId
      )
    )
    .toBe(true);
  // Hidden, and still on the folder: preparing a tab takes the reader nowhere.
  await expect
    .poll(async () =>
      page.evaluate(() =>
        [...document.querySelectorAll('[data-tab][data-active]')]
          .filter((node) => node.querySelector('[data-test="preview-surface"]'))
          .map((node) => node.dataset.active)
      )
    )
    .toContain('false');
  await expect(page).toHaveURL(/\/browse\/Projects$/);

  // Away again, so the counts below are the counts this journey expects.
  await strip
    .locator('[data-test="tab"]')
    .filter({ has: page.locator('[role="tab"][title="warm.png"]') })
    .first()
    .locator('[data-test="tab-close"]')
    .click();
  await expect(tabs).toHaveCount(4);

  /**
   * And a text file is ready on the *first* arrival, not merely quicker.
   *
   * Warming it used to mean reading the file into the browser's cache, which left
   * the page still having to mount and ask — so the first time the reader went to
   * the tab they saw a spinner and then the text. A document in ONLYOFFICE does not
   * do that, because what was prepared is the viewer itself; the text editor now
   * keeps the file for its tab, which is where the page looks before it asks
   * anything.
   *
   * Held with the file held back again: the request is refused, so the only way the
   * text can be on screen is that the tab had it before it was ever visited.
   */
  fs.writeFileSync(
    path.join(volume, 'warm.txt'),
    Array.from({ length: 40 }, (_, line) => `line ${line + 1} of a warmed file`).join('\n')
  );
  await page.goto('/browse/Projects');
  // This file's own read, not merely some read of the editor endpoint: the document
  // tabs beside it are being prepared at the same moment and their markdown preview
  // reads through the same door.
  const readWhileWarming = page.waitForResponse(
    (response) =>
      response.url().includes('/api/editor') &&
      decodeURIComponent(response.url()).includes('warm.txt')
  );
  await page.locator('[title="warm.txt"]:not([role="tab"])').first().click({ button: 'middle' });
  await expect(tabs).toHaveCount(5);
  // The warming has read it: what follows cannot be the page reading it again.
  await readWhileWarming;

  await page.route('**/api/editor?**', (request) => request.abort());
  await strip.locator('[role="tab"][title="warm.txt"]').click();
  await expect(page).toHaveURL(/\/editor\/Projects\/warm\.txt$/);
  await expect(page.locator('.cm-content')).toContainText('of a warmed file');
  await expect(page.getByText('Loading file…')).toHaveCount(0);
  await page.unroute('**/api/editor?**');

  await strip
    .locator('[data-test="tab"]')
    .filter({ has: page.locator('[role="tab"][title="warm.txt"]') })
    .first()
    .locator('[data-test="tab-close"]')
    .click();
  await expect(tabs).toHaveCount(4);
  await page.goto('/browse/Projects');

  // The menu says so too, for whoever has no middle button.
  await document().click({ button: 'right' });
  await page.getByRole('button', { name: 'Open in a new tab' }).click();
  await expect(tabs).toHaveCount(5);
  await expect(page).toHaveURL(/\/(open|editor)\/Projects\/tabbed\.md$/);

  // And the cross on the document closes the tab it was opened in, rather than
  // turning that tab back into a folder listing — which would leave two identical
  // explorer tabs and nothing to tell them apart.
  //
  // The count is the assertion: had it turned the tab back into a folder listing
  // there would still be five. Not the address — the tab that takes over here is
  // another document tab on the same file, because three of them were opened.
  await page.locator('[data-active="true"] [data-test="preview-close"]').click();
  await expect(tabs).toHaveCount(4);

  // And the tab in front afterwards is one of the others, not the one that went.
  await expect(strip.locator('[data-test="tab"][data-active="true"]')).toHaveCount(1);

  /**
   * A text file does the same, and its cross means the same thing.
   *
   * It goes to the editor rather than to the preview, which is half of everything
   * somebody opens in a tab — a `.txt`, a `.md`, a `.json` — and its cross left
   * that tab sitting on a folder listing while the office documents beside it
   * closed theirs.
   */
  await page.goto('/browse/Projects');
  await expect(tabs).toHaveCount(4);
  await page.locator('[title="tabbed.txt"]:not([role="tab"])').first().dblclick();
  await expect(tabs).toHaveCount(5);
  await expect(page).toHaveURL(/\/editor\/Projects\/tabbed\.txt$/);

  /**
   * And what was typed in it survives another tab coming forward.
   *
   * The editor is a page, and a page is unmounted the moment a tab is brought
   * forward — so everything typed since the last save went with it, silently, for
   * a click that never said "discard". The preview keeps a document by keeping its
   * session alive; the editor cannot, so the tab keeps the text.
   */
  await page.locator('.cm-content').click();
  await page.keyboard.type('typed in a tab');
  await expect(page.locator('.cm-content')).toContainText('typed in a tab');
  const editorTab = strip.locator('[role="tab"][title="tabbed.txt"]');

  await tabs.first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects$/);
  await editorTab.click();
  await expect(page).toHaveURL(/\/editor\/Projects\/tabbed\.txt$/);

  await expect(page.locator('.cm-content')).toContainText('typed in a tab');
  // Still unsaved, which is the other half: handed back as the document, the
  // editor would consider it written and leave the save button grey over text
  // that exists nowhere but this window.
  await expect(page.getByText('Unsaved changes')).toBeVisible();

  /**
   * The cross closes the tab it was opened in — said out loud, since the text above was
   * never saved, and said in the application's own dialog.
   *
   * `confirm` was answering here: the browser's box, headed by the server's address and
   * port, over a question about somebody's file. Nothing but a browser can tell that
   * apart from a dialog, so the browser is asked to record every box of its own that
   * opens, and the assertion is that none did.
   */
  const editorBoxes = [];
  const watchForEditorBoxes = (dialog) => {
    editorBoxes.push(dialog.message());
    return dialog.dismiss();
  };
  page.on('dialog', watchForEditorBoxes);
  await page.locator('[data-test="editor-close"]').click();
  await expect(page.locator('[data-test="ask-confirm"]')).toBeVisible();

  // Called off, and the text is still there in its tab.
  await page.locator('[data-test="ask-cancel"]').click();
  await expect(page.locator('[data-test="ask-confirm"]')).toHaveCount(0);
  await expect(tabs).toHaveCount(5);
  await expect(page.locator('.cm-content')).toContainText('typed in a tab');

  await page.locator('[data-test="editor-close"]').click();
  await page.locator('[data-test="ask-confirm"]').click();
  await expect(tabs).toHaveCount(4);
  await expect(page).not.toHaveURL(/\/editor\//);
  expect(editorBoxes).toEqual([]);
  /**
   * And the watcher goes with the assertion it was for.
   *
   * A dialog listener is not a bystander: while one is attached the browser stops
   * dismissing dialogs by itself and waits to be answered. `beforeunload` is a dialog —
   * the one dialog no page can replace — so a listener left over from an earlier
   * assertion answers it for every navigation that follows, and answers it "stay
   * here": the navigation is cancelled and the journey carries on somewhere it did not
   * mean to be.
   */
  page.off('dialog', watchForEditorBoxes);

  /**
   * And where the reader was, with nothing typed at all.
   *
   * Scrolled down and a run of text selected, then another tab in front and back:
   * the complaint was landing at the top of the file with nothing selected, which
   * no unit suite can see — jsdom has no layout, so nothing there ever scrolls.
   */
  await page.goto('/browse/Projects');
  await page.locator('[title="plain.txt"]:not([role="tab"])').first().dblclick();
  await expect(page).toHaveURL(/\/editor\/Projects\/plain\.txt$/);
  await expect(page.locator('.cm-content')).toBeVisible();

  const where = () =>
    page.evaluate(() => {
      const scroller = document.querySelector('.cm-scroller');
      const selection = window.getSelection();
      return {
        scrollTop: Math.round(scroller?.scrollTop ?? 0),
        selected: String(selection?.toString() || ''),
      };
    });

  await page.locator('.cm-scroller').evaluate((node) => {
    node.scrollTop = 600;
  });
  // A run of text selected with the keyboard, which is what a reader's selection
  // looks like to the editor.
  await page.locator('.cm-content').click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Shift+ArrowUp');
  await page.keyboard.press('Shift+ArrowUp');
  const before = await where();
  expect(before.selected.length).toBeGreaterThan(0);

  const plainTab = strip.locator('[role="tab"][title="plain.txt"]');
  await tabs.first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects$/);
  await plainTab.click();
  await expect(page).toHaveURL(/\/editor\/Projects\/plain\.txt$/);

  /**
   * And coming back reads nothing from the server.
   *
   * The page is unmounted the moment another tab comes forward, so it used to read
   * the file again on the way back: every glance at another tab cost a spinner and a
   * redraw of everything. Held with the file held back — the request never answers —
   * so the only way the text can be on screen is that the tab had it already.
   */
  await page.route('**/api/editor?**', (request) => request.abort());
  const plainTabFirst = strip.locator('[role="tab"][title="plain.txt"]');
  await tabs.first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects$/);
  await plainTabFirst.click();
  await expect(page).toHaveURL(/\/editor\/Projects\/plain\.txt$/);

  // Whichever lines the editor draws — it renders the window the reader is in, not
  // the whole file — they are lines of this file, arrived without asking for it.
  await expect(page.locator('.cm-content')).toContainText('of a file worth scrolling');
  await expect(page.getByText('Loading file…')).toHaveCount(0);
  await page.unroute('**/api/editor?**');

  await expect.poll(async () => (await where()).selected).toBe(before.selected);
  // Back where it was, not merely somewhere below the top: the editor draws what
  // is in view and estimates the rest, so a position written into it before it
  // has measured is clamped to whatever fits. Within a line of it, because what
  // is put back is the line that was at the top rather than a number of pixels.
  await expect.poll(async () => (await where()).scrollTop).toBeGreaterThan(before.scrollTop - 40);

  // Put back, so the counts below are the counts this journey expects.
  await tabs
    .filter({ has: page.locator('[role="tab"][title="plain.txt"]') })
    .first()
    .locator('[data-test="tab-close"]')
    .click();

  /**
   * The order of the tabs is the reader's.
   *
   * Two folders being compared belong side by side, whichever order they happened
   * to be opened in. Dragging is how every browser says it; the menu says the same
   * thing for a touch screen and for the keyboard, and both are checked here
   * because only a browser can say whether a tab can be picked up at all.
   */
  const tabButtons = strip.locator('[data-test="tab"] [role="tab"]');
  const names = () => tabButtons.evaluateAll((list) => list.map((node) => node.title));

  // Four tabs, each somewhere of its own, so the order can be read at all.
  await expect(tabButtons).toHaveCount(4);
  for (const [index, place] of ['Alpha', 'Beta', 'Gamma'].entries()) {
    await tabButtons.nth(index).click();
    await page.goto(`/browse/Projects/${place}`);
  }
  await tabButtons.nth(3).click();
  await page.goto('/browse/Projects');
  await expect.poll(names).toEqual(['Alpha', 'Beta', 'Gamma', 'Projects']);

  // The last, dragged onto the first: it takes that place and the rest shift.
  await strip
    .locator('[data-test="tab"]')
    .last()
    .dragTo(strip.locator('[data-test="tab"]').first());
  await expect.poll(names).toEqual(['Projects', 'Alpha', 'Beta', 'Gamma']);

  // And one place back the other way, from the tab's own menu.
  await tabButtons.first().click({ button: 'right' });
  await page.locator('[data-test="tab-move-right"]').click();
  await expect.poll(names).toEqual(['Alpha', 'Projects', 'Beta', 'Gamma']);

  // Where there is nowhere to go, the menu says so rather than doing nothing.
  await tabButtons.first().click({ button: 'right' });
  await expect(page.locator('[data-test="tab-move-left"]')).toBeDisabled();
  await expect(page.locator('[data-test="tab-move-right"]')).toBeEnabled();

  /**
   * A new tab lands at the end of the row, wherever it was opened from — which is
   * where Edge and Chrome put one, and where somebody who opened it will look for
   * it. It used to land beside the tab it came from, so a row built up backwards.
   */
  await tabButtons.first().click();
  await strip.locator('[data-test="tab-new"]').click();
  await expect.poll(names).toEqual(['Alpha', 'Projects', 'Beta', 'Gamma', 'Volumes']);

  /**
   * And closing every one of them means starting again: a window with no tabs has
   * nowhere to be.
   */
  await strip.locator('[data-test="tab-close-all"]').click();
  await expect(tabs).toHaveCount(1);
  await expect(page).toHaveURL(/\/browse\/?$/);
  // With one tab there is nothing left to close them all with.
  await expect(strip.locator('[data-test="tab-close-all"]')).toHaveCount(0);

  // Back to the row the rest of this journey expects.
  for (const place of ['Projects/Alpha', 'Projects/Beta', 'Projects']) {
    await strip.locator('[data-test="tab-new"]').click();
    await page.goto(`/browse/${place}`);
  }
  await expect(tabs).toHaveCount(4);

  /**
   * A folder tab comes back where it was, with what was selected still selected.
   *
   * The tab already holds its listing, its selection and the rename it is in the
   * middle of. Read again from the server, all of it goes and the reader lands at
   * the top of a folder they had scrolled — which is what it did, and no unit
   * suite can see it: jsdom has no layout, so nothing there ever scrolls.
   */
  await tabs.first().getByRole('tab').click();
  await page.goto('/browse/Projects/Many');
  const rows = page.locator('[data-selected]');
  await expect(rows.first()).toBeVisible();

  // The listing's own scroller, which is what the view scrolls and remembers.
  const folderScrollTop = () =>
    page.evaluate(() => {
      const target = document.querySelector('.upload-drop-target');
      return Math.round(target?.scrollTop ?? 0);
    });

  // Somewhere in the middle of it, and one file chosen there.
  await page.locator('.upload-drop-target').evaluate((node) => {
    node.scrollTop = 900;
  });
  await page.locator('[title="file-120.txt"]').first().scrollIntoViewIfNeeded();
  await page.locator('[title="file-120.txt"]').first().click();
  await expect(page.locator('[title="file-120.txt"][data-selected="true"]').first()).toBeVisible();
  const scrolledTo = await folderScrollTop();
  expect(scrolledTo).toBeGreaterThan(0);

  const manyTab = strip.locator('[role="tab"][title="Many"]');
  await strip.locator('[data-test="tab"]').last().getByRole('tab').click();
  await expect(page).not.toHaveURL(/\/browse\/Projects\/Many$/);
  await manyTab.click();
  await expect(page).toHaveURL(/\/browse\/Projects\/Many$/);

  // Still chosen, and back where it was rather than at the top.
  await expect(page.locator('[title="file-120.txt"][data-selected="true"]').first()).toBeVisible();
  await expect.poll(folderScrollTop).toBeGreaterThan(scrolledTo - 20);

  /**
   * And the same in a folder long enough that it is not all drawn at once.
   *
   * This is where it went wrong for real. A hundred and sixty rows are on the
   * page the moment it renders, so one frame is enough to put a tab back where
   * it was; twelve hundred are drawn a screenful at a time, and on the frame the
   * place is asked for the container is barely a screen tall. The browser clamps
   * a position no container can hold, and clamping it lands at the top — with
   * the selection sitting there intact, which is exactly how it was reported.
   */
  await page.goto('/browse/Projects/Deep');
  await expect(page.locator('[title="row-0001.txt"]').first()).toBeVisible();

  // In the list view, where a folder this long is drawn as a window over it
  // rather than as twelve hundred rows: the rows on screen are decided from the
  // scroll position and the height of the box, and on the frame a returning tab
  // asks to be put back, neither of those is known yet.
  //
  // It is also what makes this folder look different from every other one, which
  // is the other half of what is being asked here: how a folder is shown is its
  // own preference, walking into another folder applies that folder's to the
  // window, and where the reader was is remembered per view because the same
  // folder is a different height in each.
  await page.getByRole('button', { name: 'List view' }).first().click();
  await expect(page.locator('[data-test="listing"]')).toHaveAttribute('data-view', 'list');
  // Read back from the server, so what follows is not racing the save.
  await page.goto('/browse/Projects/Deep');
  await expect(page.locator('[data-test="listing"]')).toHaveAttribute('data-view', 'list');
  await expect(page.locator('[title="row-0001.txt"]').first()).toBeVisible();

  await page.locator('.upload-drop-target').evaluate((node) => {
    node.scrollTop = 4000;
  });
  await expect.poll(folderScrollTop).toBeGreaterThan(3500);
  const deepScrolledTo = await folderScrollTop();

  // The tab that was on Many is the one now on Deep: it is where `goto` went.
  const deepTab = strip.locator('[role="tab"][title="Deep"]');
  await strip.locator('[data-test="tab"]').last().getByRole('tab').click();
  await expect(page).not.toHaveURL(/\/browse\/Projects\/Deep$/);
  await deepTab.click();
  await expect(page).toHaveURL(/\/browse\/Projects\/Deep$/);

  // Shown the way this folder is shown, rather than the way the tab it was left
  // for was — and therefore asked about under the right view.
  await expect(page.locator('[data-test="listing"]')).toHaveAttribute('data-view', 'list');
  await expect.poll(folderScrollTop).toBeGreaterThan(deepScrolledTo - 40);

  // Back to the view the rest of this journey is written against.
  await page.getByRole('button', { name: 'Grid view' }).first().click();

  /**
   * A tab kept on purpose, and the same place beside itself.
   *
   * Both live in the tab's own menu, and both are only provable in a browser: a
   * pinned tab has no name and no cross, which is a question about what is drawn,
   * and a duplicate is a second tab that has to arrive beside the first rather
   * than at the end of the row.
   */
  await page.goto('/browse/Projects/Twin');
  const twinTab = strip.locator('[data-test="tab"]').filter({
    has: page.locator('[role="tab"][title="Twin"]'),
  });
  // Waited for before the row is counted, because `count` is a snapshot and does not
  // retry: `goto` answers when the document has loaded, and the strip arrives a chunk
  // later, with the route the address names. A count taken in that gap reads nothing
  // at all, and every count this journey compares against it is then measured from
  // zero — which is exactly how this read four tabs as none.
  await expect(twinTab).toHaveCount(1);
  /**
   * The tab's own menu, and a check that it can actually be pressed.
   *
   * `toBeVisible` is not that check, and said so: the menu used to be drawn inside the
   * tab, and the strip is `overflow-hidden` — which is what makes tabs share the room
   * and narrow instead of spilling out of the row — so the menu was clipped away
   * entirely. An element clipped by an ancestor still has a box and still reports
   * visible, which is why this journey watched the menu open for weeks while nobody
   * could pin a tab or duplicate one.
   *
   * What discriminates is what the browser says is *under the pointer* there.
   */
  const openTabMenu = async (tab) => {
    await tab.getByRole('tab').click({ button: 'right' });
    const menu = page.locator('[data-test="tab-menu"]');
    await expect(menu).toBeVisible();
    const box = await menu.boundingBox();
    const onTop = await page.evaluate(
      ([x, y]) => {
        const at = document.elementFromPoint(x, y);
        return Boolean(at && at.closest('[data-test="tab-menu"]'));
      },
      [box.x + box.width / 2, box.y + 8]
    );
    expect(onTop).toBe(true);
    return menu;
  };

  const openTabs = await tabs.count();
  await openTabMenu(twinTab.first());
  await page.locator('[data-test="tab-duplicate"]').click();
  await expect(tabs).toHaveCount(openTabs + 1);
  // Beside the one it came from, and in front.
  const titles = await strip
    .locator('[data-test="tab"] [role="tab"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('title')));
  expect(titles.filter((title) => title === 'Twin')).toHaveLength(2);
  expect(titles.indexOf('Twin') + 1).toBe(titles.lastIndexOf('Twin'));
  await expect(page).toHaveURL(/\/browse\/Projects\/Twin$/);

  // And away again, so the rest of this journey counts what it expects to.
  await strip
    .locator('[data-test="tab"][data-active="true"] [data-test="tab-close"]')
    .first()
    .click();
  await expect(tabs).toHaveCount(openTabs);

  await openTabMenu(twinTab.first());
  await page.locator('[data-test="tab-pin"]').click();

  const pinned = strip.locator('[data-test="tab"][data-pinned="true"]');
  await expect(pinned).toHaveCount(1);
  // At the front of the row, its icon and nothing else, and no cross to lose it by.
  await expect(strip.locator('[data-test="tab"]').first()).toHaveAttribute('data-pinned', 'true');
  await expect(pinned.getByRole('tab')).toHaveText('');
  await expect(pinned.locator('[data-test="tab-close"]')).toHaveCount(0);

  // Closing them all leaves it: that is what keeping a tab means.
  await page.locator('[data-test="tab-close-all"]').click();
  await expect(tabs).toHaveCount(1);
  await expect(strip.locator('[data-test="tab"]').first()).toHaveAttribute('data-pinned', 'true');

  await openTabMenu(pinned.first());
  await page.locator('[data-test="tab-pin"]').click();
  await expect(strip.locator('[data-test="tab"][data-pinned="true"]')).toHaveCount(0);

  /**
   * Where a tab has been is the tab's, not the window's.
   *
   * Pressing Back with several tabs open used to take the reader to whatever
   * address they last looked at, in whichever tab that was. Only a browser can
   * answer this: it is the toolbar's own button, and it is about what the history
   * of a window does when two tabs have been walking about in it.
   */
  await page.goto('/browse/Projects');
  await page.locator('[title="Alpha"]:not([role="tab"])').first().dblclick();
  await expect(page).toHaveURL(/\/browse\/Projects\/Alpha$/);

  // A second tab, walked somewhere else entirely.
  await page.locator('[data-test="tab-new"]').click();
  await page.goto('/browse/Projects/Beta');
  await expect(page).toHaveURL(/\/browse\/Projects\/Beta$/);

  // Back in the first tab walks *its* trail, not the window's.
  await strip.locator('[data-test="tab"]').first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects\/Alpha$/);
  await page.locator('[data-test="nav-back"]').click();
  await expect(page).toHaveURL(/\/browse\/Projects$/);
  // And forward again, in the same tab.
  await page.locator('[data-test="nav-forward"]').click();
  await expect(page).toHaveURL(/\/browse\/Projects\/Alpha$/);

  // A tab that has been nowhere says so, rather than leaving through the window
  // into whatever another tab was looking at.
  await page.locator('[data-test="tab-new"]').click();
  await expect(page).toHaveURL(/\/browse\/?$/);
  await expect(page.locator('[data-test="nav-back"]')).toBeDisabled();

  await page.locator('[data-test="tab-close-all"]').click();

  /**
   * Files dropped onto a tab.
   *
   * A tab is a folder that is already open, which makes it the cheapest target
   * there is for a move. The drag is dispatched rather than performed: what is
   * being asked is whether the strip reads it and whether the file really moves,
   * and a synthetic drag answers both without depending on how a headless browser
   * drives a mouse.
   */
  fs.writeFileSync(path.join(volume, 'Alpha', 'to-move.txt'), 'moved by a tab\n');
  await page.goto('/browse/Projects/Alpha');
  await expect(page.locator('[title="to-move.txt"]').first()).toBeVisible();
  await page.locator('[data-test="tab-new"]').click();
  await page.goto('/browse/Projects/Beta');
  await strip.locator('[data-test="tab"]').first().getByRole('tab').click();
  await expect(page).toHaveURL(/\/browse\/Projects\/Alpha$/);

  const betaTab = strip.locator('[data-test="tab"]').filter({
    has: page.locator('[role="tab"][title="Beta"]'),
  });
  await betaTab.first().evaluate((node) => {
    const transfer = new DataTransfer();
    transfer.setData(
      'application/json',
      JSON.stringify([{ name: 'to-move.txt', path: 'Projects/Alpha', kind: 'txt' }])
    );
    for (const type of ['dragover', 'drop']) {
      node.dispatchEvent(
        new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true })
      );
    }
  });

  await expect
    .poll(() => onDisk('Beta', 'to-move.txt'), { timeout: 15_000 })
    .toBe('moved by a tab\n');
  expect(fs.existsSync(path.join(volume, 'Alpha', 'to-move.txt'))).toBe(false);

  await page.locator('[data-test="tab-close-all"]').click();

  /**
   * Several entries chosen, several tabs.
   *
   * Opening the first and dropping the rest is the kind of answer that makes
   * somebody stop using the menu — they said what they wanted, once per entry.
   */
  await page.goto('/browse/Projects');
  await page.locator('[title="Alpha"]:not([role="tab"])').first().click();
  await page
    .locator('[title="Beta"]:not([role="tab"])')
    .first()
    .click({ modifiers: ['Meta'] });
  await page.locator('[title="Beta"]:not([role="tab"])').first().click({ button: 'right' });
  await page.getByText(/Open 2 in new tabs/).click();

  await expect(tabs).toHaveCount(3);
  const opened = await strip
    .locator('[data-test="tab"] [role="tab"]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('title')));
  expect(opened).toContain('Alpha');
  expect(opened).toContain('Beta');

  await page.locator('[data-test="tab-close-all"]').click();

  /**
   * The strip does not make the page taller than the window.
   *
   * It did: added above a layout that was already a viewport tall, every screen
   * became the viewport *plus* the strip, the document grew a scrollbar and the
   * bottom of every folder sat below the fold. The reachability sweeps at the end
   * of this file did not see it — content you can scroll to is reachable — so this
   * is the assertion that would have.
   */
  const overflowing = () =>
    page.evaluate(() => {
      const root = document.scrollingElement || document.documentElement;
      return {
        scrollHeight: root.scrollHeight,
        clientHeight: root.clientHeight,
        scrollWidth: root.scrollWidth,
        clientWidth: root.clientWidth,
      };
    });

  for (const route of ['/browse/Projects', '/trash', '/settings/user-preferences']) {
    await page.goto(route);
    await expect(strip).toBeVisible();
    const box = await overflowing();
    expect(box.scrollHeight, `${route} is taller than the window: ${JSON.stringify(box)}`).toBe(
      box.clientHeight
    );
    expect(box.scrollWidth, `${route} is wider than the window: ${JSON.stringify(box)}`).toBe(
      box.clientWidth
    );
  }

  // On a phone the strip is the one thing added above everything else, and the
  // width it wants does not exist there. It has to scroll inside itself rather
  // than push the page sideways or cover anything — checked with the same reader
  // the sweeps at the end of this file use, since those run with tabs off.
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await page.goto('/browse/Projects');
    await expect(strip).toBeVisible();
    await page.mouse.move(2, 2);
    const hidden = await page.evaluate(findUnreachableContent);
    expect(
      hidden,
      `the strip hides content on a phone: ${JSON.stringify(hidden, null, 2)}`
    ).toEqual([]);
    const box = await overflowing();
    expect(box.scrollHeight, `a phone scrolls the page: ${JSON.stringify(box)}`).toBe(
      box.clientHeight
    );
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
  }

  await page.goto('/settings/user-preferences');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'false');
  await expect(strip).toHaveCount(0);
});

/**
 * Two folders side by side, and a file dragged from one into the other.
 *
 * Which is what a file manager is for, and none of it can be asserted anywhere
 * but in a browser: that two panes are *drawn* at once, that the sidebar stays
 * one sidebar, that each pane says where it is rather than both saying the same
 * place, and that a drag across the divider leaves one side and arrives on the
 * other. The last one is the whole feature — the pane the files arrive in used
 * to be told nothing, because with one pane the destination was never on screen.
 */
test('two folders sit side by side, and a file is dragged across', async () => {
  for (const name of ['Ship', 'Dock', 'Depot', 'Yard', 'Alone', 'Spare']) {
    fs.mkdirSync(path.join(volume, name), { recursive: true });
  }
  fs.writeFileSync(path.join(volume, 'Ship', 'crate.txt'), 'dragged across\n');
  fs.writeFileSync(path.join(volume, 'leaflet.md'), '# A leaflet\n\nin a pane.\n');

  const strip = page.locator('[data-test="tab-strip"]');
  const panes = page.locator('[data-test="tab-pane"]');
  const entries = strip.locator('[data-test="tab"]');

  // Tabs on: the journey before this one leaves the preference off, and a pair
  // is two tabs at once.
  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await expect(preference).toBeVisible();
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  // A tab for each folder, the extra ones opened behind so the reader stays put.
  await page.goto('/browse/Projects');
  for (const name of ['Dock', 'Depot', 'Yard', 'Alone', 'Spare']) {
    await expect(page.locator(`[title="${name}"]:not([role="tab"])`).first()).toBeVisible();
    await page
      .locator(`[title="${name}"]:not([role="tab"])`)
      .first()
      .dblclick({ modifiers: ['ControlOrMeta'] });
  }
  await page.locator('[title="Ship"]:not([role="tab"])').first().dblclick();
  await expect(page).toHaveURL(/\/browse\/Projects\/Ship$/);
  await expect(page.locator('[title="crate.txt"]').first()).toBeVisible();
  await expect(panes).toHaveCount(1);

  const entryFor = (name) =>
    entries.filter({ has: page.locator(`[role="tab"][title*="${name}"]`) });

  // Grouped from the tab's own menu, with the reader's own tab on the left.
  await entryFor('Dock').getByRole('tab').click({ button: 'right' });
  await page.locator('[data-test="tab-show-right"]').click();

  await expect(panes).toHaveCount(2);
  // One sidebar for the two of them, which is what was asked for.
  await expect(page.locator('[data-test="browser-aside"]')).toHaveCount(1);
  // And one entry in the strip carrying both names, not two entries.
  const pairEntries = strip.locator('[data-test="tab"][data-paired="true"]');

  await expect(
    entries.filter({ has: page.locator('[role="tab"][title="Ship ↔ Dock"]') })
  ).toHaveCount(1);
  await expect(entries.filter({ has: page.locator('[role="tab"][title="Dock"]') })).toHaveCount(0);

  // Each pane says where *it* is, rather than both saying the same place.
  const headers = page.locator('[data-test="pane-header"]');
  await expect(headers).toHaveCount(2);
  await expect(headers.first()).toContainText('Ship');
  await expect(headers.last()).toContainText('Dock');

  const right = panes.last();
  const rightSurface = right.locator('.upload-drop-target');
  await expect(rightSurface).toBeVisible();
  await expect(right.locator('[title="crate.txt"]')).toHaveCount(0);

  // The drag the whole thing is for, onto the empty space of the other pane —
  // where a reader aims, and where there was nothing to aim at until the
  // scroller took the drop.
  await panes.first().locator('[title="crate.txt"]').first().dragTo(rightSurface);

  // Both sides waited for, because a move is not one instant: the content is
  // placed under its new name and only then is the source taken away, so there
  // is a moment when the file is in both folders. Reading the source the
  // instant the destination appears is reading that moment — it passes on a
  // quiet machine and fails on a loaded one, which is what it did. Waiting for
  // the absence keeps the assertion's teeth: a copy would never satisfy it.
  await expect.poll(() => fs.existsSync(path.join(volume, 'Dock', 'crate.txt'))).toBe(true);
  await expect.poll(() => fs.existsSync(path.join(volume, 'Ship', 'crate.txt'))).toBe(false);
  // And the pane it arrived in shows it without being walked into.
  await expect(right.locator('[title="crate.txt"]').first()).toBeVisible();
  await expect(panes.first().locator('[title="crate.txt"]')).toHaveCount(0);

  // The divider moves, and the panes share the width the reader gave them.
  const widthOf = async (pane) => (await pane.boundingBox()).width;
  const before = await widthOf(panes.first());
  const bar = await page.locator('[data-test="pane-divider"]').boundingBox();
  await page.mouse.move(bar.x + bar.width / 2, bar.y + bar.height / 2);
  await page.mouse.down();
  await page.mouse.move(bar.x - 160, bar.y + bar.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => widthOf(panes.first())).toBeLessThan(before - 80);

  // Unfolded, either half is one press away.
  await pairEntries.first().locator('[data-test="tab-unfold"]').click();
  const members = page.locator('[data-test="tab-pair-member"]');
  await expect(members).toHaveCount(2);
  await members.last().click();
  await expect(page).toHaveURL(/\/browse\/Projects\/Dock$/);
  await expect(right).toHaveAttribute('data-focused', 'true');

  // A second pair, in another entry, with an ordinary tab beside them both —
  // which is the whole of what belonging to the tabs rather than to the window
  // buys: the window is not "split", these two tabs are.
  await entryFor('Depot').getByRole('tab').click();
  await expect(panes).toHaveCount(1);
  await entryFor('Yard').getByRole('tab').click({ button: 'right' });
  await page.locator('[data-test="tab-show-right"]').click();
  await expect(panes).toHaveCount(2);
  await expect(pairEntries).toHaveCount(2);

  // And the lone tab is still one pane.
  await entryFor('Alone').getByRole('tab').click();
  await expect(panes).toHaveCount(1);
  await expect(page.locator('[data-test="pane-header"]')).toHaveCount(0);

  // Back to the first pair, which is still a pair.
  await entryFor('Ship').getByRole('tab').click();
  await expect(panes).toHaveCount(2);

  // The tab a pane is already on is refused: two panes on one tab would share
  // one listing and one selection, a mirror rather than a comparison.
  await entryFor('Ship').getByRole('tab').dragTo(panes.last().locator('.upload-drop-target'));
  await expect(headers.first()).toContainText('Ship');
  await expect(headers.last()).toContainText('Dock');

  // The other way in: a tab dragged out of the strip and dropped in a pane,
  // which takes that pane over. Asserted in a browser rather than only in the
  // store, because a target that forgets to refuse the default never takes a
  // drop at all.
  await entryFor('Alone').getByRole('tab').dragTo(panes.last().locator('.upload-drop-target'));
  await expect(headers.last()).toContainText('Alone');
  // And whoever was there is an ordinary tab again rather than closed.
  await expect(entries.filter({ has: page.locator('[role="tab"][title="Dock"]') })).toHaveCount(1);

  // What cannot be in a pane says so rather than being offered and doing
  // nothing: the panes are drawn by the browser layout, and a document is in no
  // layout at all — that is what makes it the whole of what its tab holds.
  // Two folders that are both on their own, grouped from the menu.
  await entryFor('Spare').getByRole('tab').click();
  await expect(panes).toHaveCount(1);
  await entryFor('Dock').getByRole('tab').click({ button: 'right' });
  await page.locator('[data-test="tab-show-right"]').click();
  await expect(panes).toHaveCount(2);

  /**
   * Swapping the two over is about the screen, and the row does not move.
   *
   * A pair is one entry in the strip, carried by one of its two tabs — and it
   * used to be carried by whichever was on the *left of the screen*. Swapping
   * moved the entry to wherever the other tab happened to sit, so the strip
   * reordered itself under the reader's hand for a gesture that reorders nothing.
   */
  const rowOrder = () => entries.evaluateAll((row) => row.map((one) => one.dataset.id));
  const beforeSwap = await rowOrder();
  await expect(headers.first()).toContainText('Spare');
  await page.locator('[data-test="pane-swap"]').first().click();
  await expect(headers.first()).toContainText('Dock');
  expect(await rowOrder(), 'the row moved when the panes were swapped').toEqual(beforeSwap);

  // And back, so the rest of this walk finds the pair the way it left it.
  await page.locator('[data-test="pane-swap"]').first().click();
  await expect(headers.first()).toContainText('Spare');
  expect(await rowOrder()).toEqual(beforeSwap);

  /**
   * And the two buttons beside each other mean two different things.
   *
   * The one that is not a cross puts this half back in the row: the pair is undone
   * and both tabs stay. That is what the cross itself used to do, which is a
   * different gesture wearing a cross — somebody pressing it has decided they are
   * done with what is in there.
   */
  // A pair is one entry carrying two tabs, so the tabs in the row are the
  // entries plus one for each pair.
  const tabsInTheRow = async () => (await entries.count()) + (await pairEntries.count());
  const wasInTheRow = await tabsInTheRow();
  await page.locator('[data-test="pane-detach"]').last().click();
  await expect(panes).toHaveCount(1);
  expect(await tabsInTheRow(), 'a tab went missing when a pane was put back').toBe(wasInTheRow);
  await expect(entryFor('Spare')).toHaveAttribute('data-paired', 'false');
  await expect(entryFor('Dock')).toHaveAttribute('data-paired', 'false');

  // Grouped again the way they were, to press the other one.
  await entryFor('Spare').getByRole('tab').click();
  await expect(panes).toHaveCount(1);
  await entryFor('Dock').getByRole('tab').click({ button: 'right' });
  await page.locator('[data-test="tab-show-right"]').click();
  await expect(panes).toHaveCount(2);
  await expect(headers.first()).toContainText('Spare');

  // The cross on a pane closes that pane, leaves the other, and the tab it was
  // holding is gone from the row rather than waiting there.
  const closing = await headers.last().innerText();
  await page.locator('[data-test="pane-close"]').last().click();
  await expect(panes).toHaveCount(1);
  await expect(page.locator('[data-test="pane-header"]')).toHaveCount(0);
  expect(await tabsInTheRow(), 'the closed pane left its tab behind').toBe(wasInTheRow - 1);
  await expect(entryFor(closing.trim())).toHaveCount(0);

  // The pane that stays is the one the reader is left in, which is the whole of
  // what a cross on a pane means.
  await expect(page).toHaveURL(/\/browse\/Projects\/Spare$/);

  // And one tab opened in place of the one the cross took away, because what
  // follows groups the document with a tab beside it and there has to be one.
  await page.locator('[data-test="tab-new"]').click();
  await expect(panes).toHaveCount(1);

  // A document is a pane like any other now, which it could not be while the
  // panes were drawn by the browser layout and a document sat outside it.
  await page.goto('/open/Projects/leaflet.md');
  await expect(panes).toHaveCount(1);
  // Alone it keeps the window to itself — no sidebar, and none of the window's own
  // controls above it — because a document opened in its own tab is the document.
  await expect(page.locator('[data-test="browser-aside"]')).toHaveCount(0);
  await expect(page.locator('[data-test="window-controls"]')).toHaveCount(0);

  // Side by side with a folder it is a pane, and the window's chrome comes back
  // because the other half needs it.
  const docEntry = entryFor('leaflet.md');
  await expect(docEntry).toHaveCount(1);
  await docEntry.getByRole('tab').click({ button: 'right' });
  await page.locator('[data-test="tab-show-right"]').click();
  await expect(panes).toHaveCount(2);
  await expect(page.locator('[data-test="browser-aside"]')).toHaveCount(1);

  /**
   * And it comes back *in the strip*, not on a row of its own.
   *
   * What the reader saw was a bell and a magnifying glass alone on a full row,
   * above every folder, for the whole life of the window — a strip's worth of
   * height spent on two buttons. The row is gone while there is a strip to carry
   * them, and the folder's own toolbar starts where the strip ends.
   */
  const controls = page.locator('[data-test="window-controls"]');
  await expect(controls).toHaveCount(1);
  await expect(page.locator('[data-test="tab-strip"] [data-test="window-controls"]')).toHaveCount(
    1
  );
  await expect(page.locator('[data-test="window-bar"]')).toHaveCount(0);
  const [stripBox, paneBox] = [
    await page.locator('[data-test="tab-strip"]').boundingBox(),
    await panes.first().boundingBox(),
  ];
  expect(
    Math.round(paneBox.y - (stripBox.y + stripBox.height)),
    'what a tab holds starts right under the strip'
  ).toBeLessThan(8);

  await page.goto('/settings/user-preferences');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'false');

  // And with no strip to carry them, the window's controls have their row back:
  // the point was never to take them away, it was to stop spending a row on them
  // when there is already one on screen.
  await page.goto('/browse/Projects');
  await expect(page.locator('[data-test="tab-strip"]')).toHaveCount(0);
  await expect(page.locator('[data-test="window-bar"]')).toHaveCount(1);
  await expect(
    page.locator('[data-test="window-bar"]').getByRole('button', { name: 'Open notifications' })
  ).toHaveCount(1);
});

/**
 * What a pane draws, and where it draws it.
 *
 * Three faults of one shape: a pane told about the *window* rather than about its
 * own tab. A screen asks the router where it is, and in a pair only one pane is
 * the router's answer — so the editor beside a folder was handed the folder's
 * address and refused it, "Cannot open a directory in the text editor", over the
 * file it had been opened on; and a shell beside a folder asked whether the window
 * was at a terminal, was told no, and drew nothing at all. The third is the same
 * mistake about pixels: the surfaces drawn outside the page are placed from a
 * measurement of their pane, and the frame in which a pane is given another tab
 * measures nothing — which left a document with no box, and the whole window as
 * the only placement left to it, over its neighbour, for good.
 *
 * All three are about what is on the screen and where, so all three need a
 * browser.
 */
test('a pane draws its own place, and keeps to its own half', async () => {
  fs.mkdirSync(path.join(volume, 'Berth'), { recursive: true });
  fs.writeFileSync(path.join(volume, 'Berth', 'log.txt'), 'beside a folder\n');
  fs.writeFileSync(path.join(volume, 'Berth', 'sheet.md'), '# A sheet\n\nin a pane.\n');

  const strip = page.locator('[data-test="tab-strip"]');
  const panes = page.locator('[data-test="tab-pane"]');
  const entries = strip.locator('[data-test="tab"]');
  const headers = page.locator('[data-test="pane-header"]');
  const named = (title) => entries.filter({ has: page.locator(`[role="tab"][title="${title}"]`) });
  const shellEntry = strip.locator('[data-test="tab"][data-kind="terminal"]');
  /**
   * A tab dragged onto a pane, pressed and moved and let go rather than handed to
   * `dragTo`.
   *
   * `dragTo` asks whether the target takes pointers *before* anything is in the
   * air, and a pane holding a document or a shell does not: the surface over it
   * steps aside when a tab starts moving, which is in time for a reader and too
   * late for that question. So the gesture is made the way a person makes it.
   */
  const dragOnto = async (tab, pane) => {
    await tab.hover();
    await page.mouse.down();
    const box = await pane.boundingBox();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    await page.mouse.move(x, y, { steps: 12 });
    await page.mouse.move(x, y + 4, { steps: 4 });
    await page.mouse.up();
  };

  /** Opened in a tab behind, which is how the reader gets a second one. */
  const openBehind = async (name) => {
    await page
      .locator(`[title="${name}"]:not([role="tab"])`)
      .first()
      .dblclick({ modifiers: ['ControlOrMeta'] });
    await expect(named(name)).toHaveCount(1);
  };

  /**
   * Whether a surface drawn outside the page is sitting over that pane.
   *
   * Measured rather than eyeballed, and the left edge with the width is what says
   * it: a surface that has lost its box covers the window, which starts at the
   * same place and is twice as wide.
   */
  const over = async (surface, pane) => {
    const [above, below] = [await surface.boundingBox(), await pane.boundingBox()];
    if (!above || !below) return 'nothing to measure';
    const near = (one, other) => Math.abs(one - other) <= 2;
    if (!near(above.x, below.x) || !near(above.width, below.width)) {
      return `at ${Math.round(above.x)}+${Math.round(above.width)} over a pane at ${Math.round(below.x)}+${Math.round(below.width)}`;
    }
    return 'over its pane';
  };

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  try {
    // A folder, and the editor on a file inside it in a tab behind it.
    await page.goto('/browse/Projects/Berth');
    await expect(panes).toHaveCount(1);
    await openBehind('log.txt');
    await expect(page).toHaveURL(/\/browse\/Projects\/Berth$/);

    // Grouped from the editor's own entry, so the reader's tab — the folder —
    // takes the left and the editor the right. The window is at the folder, which
    // is the whole of what broke the pane beside it.
    await named('log.txt').getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await expect(headers.first()).toContainText('Berth');
    await expect(headers.last()).toContainText('log.txt');
    await expect(page).toHaveURL(/\/browse\/Projects\/Berth$/);

    // And the editor is on its own file rather than on the folder next door, which
    // it was handed and refused: "Cannot open a directory in the text editor."
    await expect(panes.last().locator('.cm-content')).toContainText('beside a folder');
    await expect(page.locator('body')).not.toContainText('Cannot open a directory');

    // A shell for the folder the reader is in, opened behind and dropped into the
    // half beside them — where the window's address is a folder's and not a
    // shell's, and where it drew nothing at all.
    const before = await entries.count();
    await page.getByRole('button', { name: 'Terminal', exact: true }).click({ button: 'middle' });
    await expect(entries).toHaveCount(before + 1);
    await dragOnto(shellEntry.getByRole('tab'), panes.last());
    await expect(page).toHaveURL(/\/browse\/Projects\/Berth$/);

    const shell = page.locator('[data-test="terminal-surface-host"][data-active="true"]');
    await expect(shell).toHaveCount(1);
    await expect(shell).toBeVisible();
    await expect.poll(() => over(shell, panes.last())).toBe('over its pane');

    // A document in a pane, which is placed from the same measurement.
    await openBehind('sheet.md');
    await dragOnto(named('sheet.md').getByRole('tab'), panes.last());
    const sheet = page.locator('[data-active="true"] [data-test="preview-surface"]');
    await expect(sheet).toBeVisible();
    await expect.poll(() => over(sheet, panes.last())).toBe('over its pane');

    // The gesture that lost it: the other half is given another tab, both panes
    // are drawn again, and for one frame there is nothing on the page to measure.
    // The document keeps its own half instead of taking the window over its
    // neighbour, where it stayed until the tab was closed.
    await dragOnto(named('log.txt').getByRole('tab'), panes.first());
    await expect(headers.first()).toContainText('log.txt');
    await expect(sheet).toBeVisible();
    await expect.poll(() => over(sheet, panes.last())).toBe('over its pane');

    // And the halves the other way round: the shell on the left of the document,
    // with the window now at the document's address.
    await dragOnto(shellEntry.getByRole('tab'), panes.first());
    await expect(headers.first()).toContainText('Berth');
    await expect(shell).toBeVisible();
    await expect.poll(() => over(shell, panes.first())).toBe('over its pane');
    await expect(sheet).toBeVisible();
    await expect.poll(() => over(sheet, panes.last())).toBe('over its pane');

    // And on a window that *opens* split, which is what a reload of a pair is.
    // This is where it was worst: the boxes used to be gone looking for when the
    // panes changed, that look happened before the page existed, it found nothing,
    // and nothing ever looked again — so the document was placed over the whole
    // window, across its neighbour's half, and stayed there. The screen beside it
    // could not even be clicked.
    await page.reload();
    await expect(panes).toHaveCount(2);
    await expect(sheet).toBeVisible();
    await expect.poll(() => over(sheet, panes.last())).toBe('over its pane');
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * Two documents side by side, and the reader looking at something else for a moment.
 *
 * What a pane costs is measured here, and it is the thing tabs were built to stop: a
 * document is not a page, it is a connection — an ONLYOFFICE document has a session on
 * a document server, a cursor, an undo history and possibly somebody else typing in it.
 * Rebuilding it is not slow, it is *lossy*, and it happened every single time a pair
 * went off the window: the right-hand half is destroyed when the pair stops being
 * drawn, and on the way out it still named its own tab, so the page in it read "my tab
 * is the one I speak for" as "the address changed under me" and ended the document.
 *
 * Only the right-hand half, which is what made it look like a mystery rather than a
 * rule: the left-hand pane is reused for whatever is shown next and has already been
 * told it holds another tab by the time its page goes.
 *
 * Marked on the element itself rather than counted: a document that was rebuilt is a
 * new node, and a mark put on the old one is the only thing a browser cannot fake.
 */
test('a pair of documents is still the same two documents when the reader comes back', async () => {
  fs.mkdirSync(path.join(volume, 'Berth'), { recursive: true });
  fs.writeFileSync(path.join(volume, 'Berth', 'sheet.md'), '# A sheet\n\nin a pane.\n');
  fs.writeFileSync(path.join(volume, 'Berth', 'note.md'), '# A note\n\nbeside it.\n');

  const strip = page.locator('[data-test="tab-strip"]');
  const panes = page.locator('[data-test="tab-pane"]');
  const entries = strip.locator('[data-test="tab"]');
  const named = (title) => entries.filter({ has: page.locator(`[role="tab"][title="${title}"]`) });
  const surfaces = page.locator('[data-test="preview-surface"]');

  /** Every document on screen, marked where it stands. */
  const mark = () =>
    surfaces.evaluateAll((nodes) => nodes.map((node) => (node.dataset.witness = 'yes')).length);
  const stillMarked = () =>
    page.locator('[data-test="preview-surface"][data-witness="yes"]').count();

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  try {
    // A folder, and both documents opened in tabs behind it.
    await page.goto('/browse/Projects/Berth');
    await expect(panes).toHaveCount(1);
    for (const name of ['sheet.md', 'note.md']) {
      await page
        .locator(`[title="${name}"]:not([role="tab"])`)
        .first()
        .dblclick({ modifiers: ['ControlOrMeta'] });
      await expect(named(name)).toHaveCount(1);
    }

    // The pair is the two documents, with the folder left as an ordinary tab beside
    // them — which is the arrangement the reader described: a double tab of
    // documents, and a normal one to go to.
    await named('sheet.md').getByRole('tab').click();
    await named('note.md').getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);

    // Both are really showing: this is a preview of each file, not an empty half.
    await expect(surfaces).toHaveCount(2);
    await expect(surfaces.first()).toContainText('A sheet');
    await expect(surfaces.last()).toContainText('A note');
    expect(await mark()).toBe(2);

    // Away to the ordinary tab, which takes both halves off the window, and back.
    // A pair is one entry in the strip, named after both its halves, so coming back
    // is that entry rather than either document's own.
    const pair = entries.filter({ has: page.locator('[role="tab"][title*="sheet.md"]') });
    await named('Berth').getByRole('tab').click();
    await expect(panes).toHaveCount(1);

    /**
     * And neither of them is drawn across the whole window on the way back.
     *
     * The half on the right is destroyed when the pair leaves the window, and its
     * box went with it — so the document in it came back placed over the *whole*
     * window and was put into its half a frame later. Measured here before the fix:
     * `0+1280`, then `756+525`. A document that is only a preview redraws; an
     * ONLYOFFICE editor lays itself out for the size it is given and then lays
     * itself out again, which is the jump that looks like it reloading.
     *
     * Watched *while* the switch happens, because it lasts a frame or two.
     */
    const watching = page.evaluate(
      () =>
        new Promise((resolve) => {
          const seen = new Set();
          let frames = 0;
          const look = () => {
            for (const surface of document.querySelectorAll('[data-test="preview-surface"]')) {
              const box = surface.getBoundingClientRect();
              seen.add(`${Math.round(box.x)}+${Math.round(box.width)}`);
            }
            frames += 1;
            if (frames >= 40) resolve([...seen]);
            else requestAnimationFrame(look);
          };
          requestAnimationFrame(look);
        })
    );
    await pair.getByRole('tab').click();
    await expect(panes).toHaveCount(2);
    const widths = await watching;
    const whole = await page.evaluate(() => window.innerWidth);
    expect(
      widths.filter((box) => Number(box.split('+')[1]) >= whole - 2),
      `a document was drawn across the whole window at some point: ${widths.join(', ')}`
    ).toEqual([]);

    // The same two documents, not two new ones: the right-hand half used to come
    // back as a fresh node every time, and with it a fresh editor.
    await expect(surfaces).toHaveCount(2);
    expect(await stillMarked()).toBe(2);
    await expect(surfaces.last()).toContainText('A note');
    // And crossing from one half to the other is not a rebuild either: the pane the
    // reader is in draws the router's own screen and the one beside it resolves its
    // own, so the crossing unmounts both pages while both tabs stay on their document.
    //
    // From the strip, where the pair unfolds into its two halves — a document covers
    // its pane without being inside it, so there is nothing of the pane left to
    // click. Which is also why this list is pressed here at all: it was drawn below
    // the very documents it crosses between, visible and unpressable, and that left a
    // pair of documents with no way of changing which half the reader is in.
    await pair.locator('[data-test="tab-unfold"]').click();
    await page.locator('[data-test="tab-pair-member"]').last().click();
    await expect(panes).toHaveCount(2);
    expect(await stillMarked()).toBe(2);
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * Two tabs on one folder are two places.
 *
 * Which is the whole of what a tab is for, and none of it was true of the second
 * one. The screen in a pane is built for a *tab* — its listing, what is selected in
 * it, where the reader is in it — but the pane was keyed on the address alone, so a
 * pane handed another tab on the same folder kept the screen built for the first.
 * The second tab was a dead panel saying the folder was empty: nothing asked of the
 * server, nothing to click. Duplicating a tab is exactly that gesture.
 *
 * And what was selected was asked of the *window* rather than of the pane, so one
 * selection served both halves: choosing a file in one half moved the highlight in
 * the other to somewhere else entirely in the list.
 */
test('two tabs on one folder keep their own listing and their own selection', async () => {
  const dir = path.join(volume, 'Twin');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['one.txt', 'two.md', 'three.pdf']) {
    fs.writeFileSync(path.join(dir, name), 'twin\n');
  }

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');
  const chosenIn = (pane) => pane.locator('[data-selected="true"]');
  const rowsIn = (pane) => pane.locator('[data-selected]');

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  try {
    await page.goto('/browse/Projects/Twin');
    await expect(rowsIn(panes.first())).toHaveCount(3);

    // The same folder in a second tab, which is the gesture the menu offers.
    await entries.first().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-duplicate"]').click();
    await expect(entries).toHaveCount(2);

    // It lists the folder itself rather than inheriting a screen built for its
    // neighbour: this is where the dead panel was.
    await expect(rowsIn(panes.first())).toHaveCount(3);
    await expect(panes.first()).not.toContainText('This folder is empty');

    // Each keeps its own selection, with only one of them on screen at a time.
    await panes.first().locator('[title="one.txt"]').first().click();
    await expect(chosenIn(panes.first())).toHaveCount(1);
    await entries.first().getByRole('tab').click();
    await expect(chosenIn(panes.first())).toHaveCount(0);
    await panes.first().locator('[title="three.pdf"]').first().click();
    await expect(chosenIn(panes.first())).toContainText('three.pdf');
    await entries.last().getByRole('tab').click();
    await expect(chosenIn(panes.first())).toContainText('one.txt');

    // And side by side, where both are on screen at once.
    await entries.first().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await expect(rowsIn(panes.first())).toHaveCount(3);
    await expect(rowsIn(panes.last())).toHaveCount(3);

    /**
     * And crossing into the other half costs nothing — which is why the click below
     * lands at all.
     *
     * The pane the reader is in drew the router's own component and the pane beside
     * it resolved the deepest one; they were two different components for the same
     * address, so moving from one half to the other rebuilt both screens. The row
     * this clicks on was replaced between the button going down and coming up, so
     * the click was swallowed whole: the first press in the other half selected
     * nothing, and a listing the reader had scrolled was put back where the tab
     * remembered it — the selection appearing somewhere else entirely in the list.
     *
     * Marked on the elements themselves: a screen that was rebuilt is a new node.
     */
    await page.evaluate(() => {
      document.querySelectorAll('[data-test="tab-pane"] .upload-drop-target').forEach((node, i) => {
        node.dataset.witness = `list-${i}`;
      });
    });

    // One selection each, and choosing in one half leaves the other alone.
    await panes.last().locator('[title="two.md"]').first().click();
    await expect(page.locator('[data-test="tab-pane"] [data-witness]')).toHaveCount(2);
    await expect(chosenIn(panes.last())).toContainText('two.md');
    await expect(chosenIn(panes.first())).toHaveCount(1);
    await expect(chosenIn(panes.first())).not.toContainText('two.md');
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * One folder, three tabs on it, two of them side by side — and each of the three
 * stays where its reader left it.
 *
 * Both halves of this were the same mistake said twice: a pane asked about the tab
 * in *front* rather than about itself.
 *
 * A listing wrote down where the reader was only while its own tab was the one in
 * front, so the half beside them never wrote anything at all. Coming back to the
 * pair, that half had no place of its own and fell back to the folder's — which
 * every tab on that folder shares — and landed where some other tab had been left.
 *
 * And a tab was told it had "come forward" only if it was the one activated, so the
 * other half was built as though the reader had just walked into the folder: read
 * again from the server, selection cleared, back to the top. Every time the pair
 * was drawn.
 */
test('three tabs on one folder each keep their own place and selection', async () => {
  // Three listings of a hundred and twenty files, each scrolled by the wheel and
  // clicked in: more gestures than any other journey here, and none of them quick.
  test.slow();

  const dir = path.join(volume, 'Trio');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 120; i += 1) {
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(3, '0')}.txt`), 'deep\n');
  }

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');

  /** Where each pane is, and what it is holding. */
  /**
   * Where each half is, said as the row the reader is looking at.
   *
   * Not as pixels: a pane that changes width — one of a pair, or a pair becoming
   * one — re-flows its listing, so the same number is a different place in the
   * folder. The row is the place; the number is how far down it happens to be.
   */
  const places = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-test="tab-pane"]')].map((pane) => {
        const list = pane.querySelector('.upload-drop-target');
        const edge = list.getBoundingClientRect().top;
        const first = [...pane.querySelectorAll('[data-selected]')].find(
          (row) => row.getBoundingClientRect().bottom > edge + 4
        );
        return {
          top: first?.getAttribute('title') ?? '',
          pixels: Math.round(list?.scrollTop ?? -1),
          selected: [...pane.querySelectorAll('[data-selected="true"]')]
            .map((row) => row.getAttribute('title'))
            .filter(Boolean),
        };
      })
    );

  /** The wheel over a pane, which is how a reader moves in a listing. */
  /** Whether that row is on screen in that half, which is what a place really is. */
  const inView = (half, title) =>
    page.evaluate(
      ([index, name]) => {
        const pane = document.querySelectorAll('[data-test="tab-pane"]')[index];
        const list = pane.querySelector('.upload-drop-target');
        const area = list.getBoundingClientRect();
        const row = [...pane.querySelectorAll('[data-selected]')].find(
          (node) => node.getAttribute('title') === name
        );
        if (!row) return false;
        const box = row.getBoundingClientRect();
        return box.bottom > area.top && box.top < area.bottom;
      },
      [half, title]
    );

  const scrollPane = async (index, amount) => {
    const box = await panes.nth(index).locator('.upload-drop-target').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, amount);
    await page.waitForTimeout(600);
  };

  /** A row that is really on screen in that pane, pressed where it is. */
  const clickRow = async (index) => {
    const aim = await page.evaluate((half) => {
      const pane = document.querySelectorAll('[data-test="tab-pane"]')[half];
      const area = pane.querySelector('.upload-drop-target').getBoundingClientRect();
      const row = [...pane.querySelectorAll('[data-selected]')].find((node) => {
        const box = node.getBoundingClientRect();
        return box.top > area.top + 100 && box.bottom < area.bottom - 40;
      });
      const box = row.getBoundingClientRect();
      return { title: row.getAttribute('title'), x: box.x + 80, y: box.y + box.height / 2 };
    }, index);
    await page.mouse.click(aim.x, aim.y);
    await page.waitForTimeout(400);
    return aim.title;
  };

  const duplicateLast = async () => {
    const before = await entries.count();
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-duplicate"]').click();
    await expect(entries).toHaveCount(before + 1);
    await expect(panes.first().locator('[data-selected]')).toHaveCount(120);
  };

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  try {
    // One tab, and only one: the journeys before this one leave their own in the
    // strip, and what is asked here is about three tabs in particular.
    await page.goto('/browse/Projects');
    // "Close every tab" is not drawn when there is only one: a window with no tabs
    // has nowhere to be, so the last one has no cross either.
    const closeEvery = page.locator('[data-test="tab-close-all"]');
    if ((await closeEvery.count()) > 0) await closeEvery.click();
    await expect(entries).toHaveCount(1);

    // One tab on the folder, well down it, holding a file.
    await page.goto('/browse/Projects/Trio');
    await expect(page.locator('[title="file-001.txt"]').first()).toBeVisible();
    await scrollPane(0, 1600);
    const alone = await clickRow(0);
    const [aloneAt] = await places();
    expect(aloneAt.pixels).toBeGreaterThan(500);

    // A second tab on the same folder, a long way down it: far enough that coming
    // back by the number of pixels rather than by the row lands somewhere else
    // entirely once the pane is half as wide.
    await duplicateLast();
    await scrollPane(0, 6000);
    const second = await clickRow(0);
    const [secondAt] = await places();

    // A third, and the last two side by side on that same folder. Forming the pair
    // used to read both halves again from the server: selection gone, back to the top.
    await duplicateLast();
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await expect(panes.last().locator('[data-selected="true"]')).toContainText(second);
    /**
     * Still looking at what it was looking at.
     *
     * Asked as "is that row still on screen" rather than "is it still the first
     * one": the pane is half the width it was, so the listing has re-flowed under
     * it — in a grid the row that was at the top is now beside two others. What
     * went wrong was of another order altogether: kept as a number of pixels, the
     * reader came back a hundred files away.
     *
     * Polled, because putting a tab back where it was is asked for over several
     * frames: a long list is not as tall as it will be on the frame it is asked.
     */
    await expect.poll(async () => inView(1, secondAt.top)).toBe(true);

    // Each half moves on its own.
    await scrollPane(1, 2400);
    const right = await clickRow(1);
    await scrollPane(0, 300);
    const left = await clickRow(0);
    const inThePair = await places();
    expect(inThePair[0].selected).toEqual([left]);
    expect(inThePair[1].selected).toEqual([right]);

    // Away to the tab that is on its own, which is exactly as it was left.
    await entries.first().getByRole('tab').click();
    await expect(panes).toHaveCount(1);
    await expect.poll(async () => (await places())[0].top).toBe(aloneAt.top);
    expect((await places())[0].selected).toEqual([alone]);
    expect((await places())[0].pixels).toBe(aloneAt.pixels);

    // And back to the pair, where both halves are exactly as they were left.
    await entries.last().getByRole('tab').click();
    await expect(panes).toHaveCount(2);
    await expect(panes.first().locator('[data-selected="true"]')).toContainText(left);
    await expect
      .poll(async () => (await places()).map((half) => half.pixels))
      .toEqual(inThePair.map((half) => half.pixels));
    expect((await places()).map((half) => half.selected)).toEqual([[left], [right]]);
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.locator('[data-test="preferences-save"]').click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * A document opened from the bottom of a folder does not take the other tabs down
 * with it.
 *
 * The reader's own path: the same folder in three tabs, two of them side by side.
 * One half is scrolled to the bottom and a document opened from down there; coming
 * back, the other half — which had never been moved from the top — was at the
 * bottom too, on the document's own row. So was the third tab.
 *
 * Two memories answer "where was I": this tab's, and the folder's, which every tab
 * on that folder shares and which is only meant as the fallback. A tab's place was
 * asked for as a number, so a tab sitting at the top answered zero — which reads as
 * no answer at all, and the folder's memory was taken instead. And a tab nobody had
 * scrolled had never written a place of its own in the first place, so even asking
 * the question properly would not have helped it.
 */
/**
 * A half keeps the row it was on when a pair is formed.
 *
 * Where a reader is in a folder was kept as a number of pixels, and a pane that
 * joins a pair is half the width it was: the listing re-flows under that number,
 * so the same number is a different place. Measured here before: a tab left with
 * `file-190` at the top came back showing `file-085` — a hundred files away, and
 * every click after that landed somewhere the reader had not chosen.
 *
 * The row is the place; the pixels are only how far down it happened to be.
 */
test('a half joining a pair keeps the row its reader was on', async () => {
  test.slow();

  const dir = path.join(volume, 'Deepen');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 300; i += 1) {
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(3, '0')}.txt`), 'deep\n');
  }

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');
  /** The row at the top of a half, and whether a given row is on screen in it. */
  const topRow = (half) =>
    page.evaluate((index) => {
      const pane = document.querySelectorAll('[data-test="tab-pane"]')[index];
      const list = pane.querySelector('.upload-drop-target');
      const edge = list.getBoundingClientRect().top;
      const row = [...pane.querySelectorAll('[data-selected]')].find(
        (node) => node.getBoundingClientRect().bottom > edge + 4
      );
      return row?.getAttribute('title') ?? '';
    }, half);
  const onScreen = (half, title) =>
    page.evaluate(
      ([index, name]) => {
        const pane = document.querySelectorAll('[data-test="tab-pane"]')[index];
        const list = pane.querySelector('.upload-drop-target').getBoundingClientRect();
        const row = [...pane.querySelectorAll('[data-selected]')].find(
          (node) => node.getAttribute('title') === name
        );
        if (!row) return false;
        const box = row.getBoundingClientRect();
        return box.bottom > list.top && box.top < list.bottom;
      },
      [half, title]
    );

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.locator('[data-test="preferences-save"]').click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');

  try {
    await page.goto('/browse/Projects');
    const closeEvery = page.locator('[data-test="tab-close-all"]');
    if ((await closeEvery.count()) > 0) await closeEvery.click();
    await expect(entries).toHaveCount(1);

    // One tab, taken a long way down the folder.
    await page.goto('/browse/Projects/Deepen');
    await expect(page.locator('[title="file-001.txt"]').first()).toBeVisible();
    const box = await panes.first().locator('.upload-drop-target').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 2600);
    await page.waitForTimeout(700);
    const wasOn = await topRow(0);
    expect(wasOn).not.toBe('file-001.txt');

    // A second tab on the same folder, and the two of them side by side — which
    // makes each half half as wide as the window was.
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-duplicate"]').click();
    await expect(entries).toHaveCount(2);
    await expect(panes.first().locator('[data-selected]')).toHaveCount(300);
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);

    // The half that was taken down there is still looking at the same row.
    await expect.poll(() => onScreen(1, wasOn)).toBe(true);
    // And the half that never moved is still at the top of the folder.
    await expect.poll(() => topRow(0)).toBe('file-001.txt');
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.locator('[data-test="preferences-save"]').click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

test('a document opened from the bottom leaves the other tabs where they were', async () => {
  // Three listings of two hundred files, scrolled and clicked in.
  test.slow();

  const dir = path.join(volume, 'Walk');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 200; i += 1) {
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(3, '0')}.txt`), 'walk\n');
  }
  // Sorts last, so it can only be reached by going to the bottom.
  fs.writeFileSync(path.join(dir, 'zz-note.md'), '# A note\n\nat the bottom\n');

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');
  /**
   * Where each half is, said as the row the reader is looking at and as the pixels
   * it took to get there. The row is the place: a pane that comes back a different
   * width re-flows its listing, so the number moves while the row does not.
   */
  const places = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-test="tab-pane"]')].map((pane) => {
        const list = pane.querySelector('.upload-drop-target');
        const edge = list.getBoundingClientRect().top;
        const first = [...pane.querySelectorAll('[data-selected]')].find(
          (row) => row.getBoundingClientRect().bottom > edge + 4
        );
        return {
          top: first?.getAttribute('title') ?? '',
          pixels: Math.round(list?.scrollTop ?? -1),
          selected: [...pane.querySelectorAll('[data-selected="true"]')]
            .map((row) => row.getAttribute('title'))
            .filter(Boolean),
        };
      })
    );
  const scrollPane = async (index, amount) => {
    const box = await panes.nth(index).locator('.upload-drop-target').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, amount);
    await page.waitForTimeout(600);
  };
  const clickRow = async (index) => {
    const aim = await page.evaluate((half) => {
      const pane = document.querySelectorAll('[data-test="tab-pane"]')[half];
      const area = pane.querySelector('.upload-drop-target').getBoundingClientRect();
      const row = [...pane.querySelectorAll('[data-selected]')].find((node) => {
        const box = node.getBoundingClientRect();
        return box.top > area.top + 150 && box.bottom < area.bottom - 80;
      });
      const box = row.getBoundingClientRect();
      return { title: row.getAttribute('title'), x: box.x + 80, y: box.y + box.height / 2 };
    }, index);
    await page.mouse.click(aim.x, aim.y);
    await page.waitForTimeout(400);
    return aim.title;
  };

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');
  const inNewTab = page.locator('[data-test="documents-in-new-tab"]');
  if ((await inNewTab.getAttribute('aria-checked')) !== 'true') {
    await inNewTab.click();
    await page.getByRole('button', { name: 'Save' }).click();
  }

  try {
    await page.goto('/browse/Projects');
    const closeEvery = page.locator('[data-test="tab-close-all"]');
    if ((await closeEvery.count()) > 0) await closeEvery.click();
    await expect(entries).toHaveCount(1);

    // The same folder three times over, the last two side by side.
    await page.goto('/browse/Projects/Walk');
    await expect(page.locator('[title="file-001.txt"]').first()).toBeVisible();
    for (const copy of [1, 2]) {
      const before = await entries.count();
      expect(before, `copy ${copy} of the folder`).toBeGreaterThan(0);
      await entries.last().getByRole('tab').click({ button: 'right' });
      await page.locator('[data-test="tab-duplicate"]').click();
      await expect(entries).toHaveCount(before + 1);
      await expect(panes.first().locator('[data-selected]')).toHaveCount(201);
    }
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await expect(panes.last().locator('[data-selected]')).toHaveCount(201);

    // One half taken to the bottom, and the document down there opened in a tab
    // of its own.
    await scrollPane(0, 20000);
    const atTheBottom = (await places())[0];
    expect(atTheBottom.pixels).toBeGreaterThan(1000);
    await panes.first().locator('[title="zz-note.md"]').first().dblclick();
    await expect(page).toHaveURL(/\/(open|editor)\/Projects\/Walk\/zz-note\.md$/);

    // Back to the pair: the half that opened it is where it was, on the document's
    // own row — and the half beside it has not moved from the top.
    await entries
      .filter({ has: page.locator('[role="tab"][title*="↔"]') })
      .getByRole('tab')
      .click();
    await expect(panes).toHaveCount(2);
    const back = await places();
    expect(back[0].top).toBe(atTheBottom.top);
    expect(back[0].selected).toEqual(['zz-note.md']);
    expect(back[1].pixels, 'the half nobody moved is still at the top').toBe(0);

    // And selecting in that half selects what was pressed, where it was pressed.
    const chosen = await clickRow(1);
    const after = await places();
    expect(after[1].selected).toEqual([chosen]);
    expect(after[1].pixels).toBe(0);
    expect(after[0].top).toBe(atTheBottom.top);

    // The third tab, which never left the top either.
    await entries.first().getByRole('tab').click();
    await expect(panes).toHaveCount(1);
    expect((await places())[0].pixels).toBe(0);
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * Two files open in the editor, side by side, and crossing from one to the other.
 *
 * The editor flashed on every crossing — the file read again, a new CodeMirror,
 * the cursor and the undo history with it. Twice over, in fact, and the reason is
 * one tick: bringing a tab forward tells the store first and the address bar
 * follows, so the half that has just come forward is "the tab in front" while the
 * window is still on the address of the half being left. Every screen in it read
 * the neighbour's place for that tick — this one read the neighbour's *file*, and
 * then its own again.
 *
 * A pane reads its own tab's address now, in both halves. The other direction needs
 * no care: walking somewhere changes the address, and the tab in front is told in a
 * watcher that runs before anything is drawn.
 */
/**
 * A click into the half beside a document is taken, on the first press.
 *
 * With a document in one half, pressing a row in the other selected nothing: the
 * reader had to click twice. Bringing a tab forward is two moves — the store first,
 * the address bar after — and the pane drew the router's own screen the moment it
 * had focus, which for that tick was still the screen for the half being *left*. So
 * the listing was replaced by a document and replaced back a frame later, and the
 * row the click was pressed on no longer existed when the button came up.
 */
test('a click in the half beside a document selects on the first press', async () => {
  test.slow();

  const dir = path.join(volume, 'Beside');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 60; i += 1) {
    fs.writeFileSync(path.join(dir, `file-${String(i).padStart(2, '0')}.txt`), 'beside\n');
  }
  fs.writeFileSync(path.join(dir, 'zz-doc.md'), '# A document\n\nin the other half\n');

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');
  const chosenIn = (half) =>
    page.evaluate((index) => {
      const pane = document.querySelectorAll('[data-test="tab-pane"]')[index];
      return [...pane.querySelectorAll('[data-keyboard-item-key]')]
        .filter(
          (row) =>
            row.matches('[data-selected="true"]') || !!row.querySelector('[data-selected="true"]')
        )
        .map((row) => row.getAttribute('data-keyboard-item-key').split('::').pop())
        .join(',');
    }, half);

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.locator('[data-test="preferences-save"]').click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');
  const inNewTab = page.locator('[data-test="documents-in-new-tab"]');
  if ((await inNewTab.getAttribute('aria-checked')) === 'true') {
    await inNewTab.click();
    await page.locator('[data-test="preferences-save"]').click();
  }

  try {
    await page.goto('/browse/Projects');
    const closeEvery = page.locator('[data-test="tab-close-all"]');
    if ((await closeEvery.count()) > 0) await closeEvery.click();
    await expect(entries).toHaveCount(1);

    // The same folder in two halves, and a document opened in the right one —
    // which is the half the reader is in.
    await page.goto('/browse/Projects/Beside');
    await expect(page.locator('[title="file-01.txt"]').first()).toBeVisible();
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-duplicate"]').click();
    await expect(entries).toHaveCount(2);
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await panes.last().locator('[title="zz-doc.md"]').first().dblclick();
    await expect(page).toHaveURL(/\/open\/Projects\/Beside\/zz-doc\.md$/);
    await expect(page.locator('[data-test="preview-surface"]')).toBeVisible();

    // One press on a row in the other half, as a reader makes it.
    const row = panes.first().locator('[data-keyboard-item-key]').nth(6);
    const name = (await row.getAttribute('data-keyboard-item-key')).split('::').pop();
    await row.click();

    await expect.poll(() => chosenIn(0)).toBe(name);
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.locator('[data-test="preferences-save"]').click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

test('crossing between two editors does not build them again', async () => {
  test.slow();

  const dir = path.join(volume, 'Texts');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, what] of [
    ['one.txt', 'first'],
    ['two.txt', 'second'],
  ]) {
    fs.writeFileSync(
      path.join(dir, name),
      Array.from({ length: 400 }, (_, line) => `line ${line + 1} of the ${what} file`).join('\n')
    );
  }

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');
  const editors = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-test="tab-pane"]')].map((pane) => {
        const scroller = pane.querySelector('.cm-scroller');
        const edge = scroller?.getBoundingClientRect().top ?? 0;
        const first = [...pane.querySelectorAll('.cm-line')].find(
          (line) => line.getBoundingClientRect().bottom > edge + 4
        );
        return {
          witness: scroller?.dataset.witness ?? 'none',
          top: Math.round(scroller?.scrollTop ?? -1),
          // The line at the top, which is where the reader is: a pixel is only how
          // far down that line happens to be.
          line: first?.textContent?.slice(0, 32) ?? '',
          text: pane.querySelector('.cm-content')?.textContent?.slice(0, 48) ?? '',
        };
      })
    );

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.locator('[data-test="preferences-save"]').click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');
  const inNewTab = page.locator('[data-test="documents-in-new-tab"]');
  if ((await inNewTab.getAttribute('aria-checked')) !== 'true') {
    await inNewTab.click();
    await page.locator('[data-test="preferences-save"]').click();
  }

  try {
    // Both files open, each in a tab of its own, and then side by side.
    await page.goto('/browse/Projects/Texts');
    for (const name of ['one.txt', 'two.txt']) {
      await page
        .locator(`[title="${name}"]:not([role="tab"])`)
        .first()
        .dblclick({ modifiers: ['ControlOrMeta'] });
      await expect(
        entries.filter({ has: page.locator(`[role="tab"][title="${name}"]`) })
      ).toHaveCount(1);
    }
    await entries
      .filter({ has: page.locator('[role="tab"][title="one.txt"]') })
      .getByRole('tab')
      .click();
    await entries
      .filter({ has: page.locator('[role="tab"][title="two.txt"]') })
      .getByRole('tab')
      .click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await expect(panes.first().locator('.cm-content')).toContainText('of the first file');
    await expect(panes.last().locator('.cm-content')).toContainText('of the second file');

    // Each editor is marked where it stands, and one of them is scrolled.
    await page.evaluate(() =>
      document.querySelectorAll('[data-test="tab-pane"] .cm-scroller').forEach((node, half) => {
        node.dataset.witness = `editor-${half}`;
      })
    );
    const box = await panes.first().locator('.cm-scroller').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 1500);
    await page.waitForTimeout(600);
    const scrolled = (await editors())[0].top;
    expect(scrolled).toBeGreaterThan(500);

    // Crossing into the other half: the same two editors, and the same places.
    const other = await panes.last().locator('.cm-scroller').boundingBox();
    await page.mouse.click(other.x + other.width / 2, other.y + other.height / 2);
    await page.waitForTimeout(1200);
    const after = await editors();
    expect(after.map((half) => half.witness)).toEqual(['editor-0', 'editor-1']);
    expect(after[0].top).toBe(scrolled);
    expect(after[0].text).toContain('of the first file');
    expect(after[1].text).toContain('of the second file');

    /**
     * And both halves come back where they were left, after a look at another tab.
     *
     * The pair is not drawn while the reader is elsewhere, so both editors are
     * taken down and built again from what their tabs kept. The half on the right
     * kept nothing: destroyed with the pair, it still named its own tab on the way
     * out, and the page read that as "the address changed under me" and threw away
     * where its reader was. It came back at the top of its file, every time, while
     * the half on the left came back where it had been left.
     */
    const otherHalf = await panes.last().locator('.cm-scroller').boundingBox();
    await page.mouse.move(otherHalf.x + otherHalf.width / 2, otherHalf.y + otherHalf.height / 2);
    await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(600);
    const placed = await editors();
    expect(placed[1].top).toBeGreaterThan(500);

    await entries.first().getByRole('tab').click();
    await expect(panes).toHaveCount(1);
    await entries
      .filter({ has: page.locator('[role="tab"][title*="↔"]') })
      .getByRole('tab')
      .click();
    await expect(panes).toHaveCount(2);
    // Both of them on the line they were on, which is what a place in a file is.
    await expect.poll(async () => (await editors())[1].line).toBe(placed[1].line);
    await expect.poll(async () => (await editors())[0].line).toBe(placed[0].line);
  } finally {
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.locator('[data-test="preferences-save"]').click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

test('the search index and folder sizes switch on from Settings, and the About page lists the tools', async () => {
  await page.goto('/settings/search-index');
  const indexSwitch = page.locator('[data-testid="search-index-switch"]');
  // Off, and movable: this installation's environment says nothing about it.
  await expect(indexSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(indexSwitch).toBeEnabled();
  await expect(page.locator('[data-testid="feature-off-notice"]')).toContainText('switch above');

  await indexSwitch.click();
  await expect(indexSwitch).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-testid="feature-off-notice"]')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[data-testid="search-index-switch"]')).toHaveAttribute(
    'aria-checked',
    'true'
  );

  await page.goto('/settings/folder-size');
  const mode = page.locator('[data-testid="folder-size-mode"]');
  await expect(mode).toHaveValue('off');
  await mode.selectOption('full');
  await expect(page.locator('[data-testid="feature-off-notice"]')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('[data-testid="folder-size-mode"]')).toHaveValue('full');

  await page.goto('/settings/about');
  const tools = page.locator('[data-testid="about-tools"]');
  await expect(tools).toBeVisible();
  // Every one, whatever this machine happens to have installed.
  await expect(tools.locator('li')).toHaveCount(7);
  await expect(page.locator('[data-testid="about-tool-status-ffmpeg"]')).toBeVisible();

  // And off again the same way, which is the other half of a switch — and
  // leaves the tests after this one the installation they were written for.
  // Left on, the index answers names from its catalogue, which learns of files
  // written straight to the disk at its next pass, not at once: the search
  // below for three hundred files planted a moment before found none.
  await page.goto('/settings/search-index');
  await page.locator('[data-testid="search-index-switch"]').click();
  await expect(page.locator('[data-testid="search-index-switch"]')).toHaveAttribute(
    'aria-checked',
    'false'
  );
  await page.goto('/settings/folder-size');
  await page.locator('[data-testid="folder-size-mode"]').selectOption('off');
  await expect(page.locator('[data-testid="feature-off-notice"]')).toBeVisible();
  await page.reload();
  await expect(page.locator('[data-testid="folder-size-mode"]')).toHaveValue('off');
  await page.goto('/settings/search-index');
  await expect(page.locator('[data-testid="search-index-switch"]')).toHaveAttribute(
    'aria-checked',
    'false'
  );
});

/**
 * A volume nothing can be written in, and a rule written for a folder.
 *
 * A volume bound `:ro`, or one the server's user may not write in, looked like
 * any other until something was attempted in it — offered New and Upload, to an
 * administrator above all — and a rule typed from the host's side of a mount
 * was saved and matched nothing (nxzai/NextExplorer#407). A read-only mount
 * cannot be made here; a folder the server may not write in can, and it is the
 * same question to the system. Root writes through any mode, so this is only
 * asked of a server that does not run as root.
 */
test('a volume nothing can be written in is marked, and a rule’s folder is chosen or corrected', async () => {
  const locked = path.join(process.env.E2E_ROOT, 'volumes', 'Locked');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'readme.txt'), 'read me');
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  fs.chmodSync(locked, 0o555);
  try {
    await page.goto('/browse/');
    await page.reload();
    const lockedMarks = page
      .locator('button', { hasText: 'Locked' })
      .locator('[data-testid="volume-read-only"]');
    if (asRoot) {
      await expect(lockedMarks).toHaveCount(0);
    } else {
      // On the home page and in the sidebar alike, and on that volume only.
      await expect(lockedMarks).toHaveCount(2);
      await expect(lockedMarks.first()).toHaveAttribute('data-reason', 'permission');
      await expect(
        page.locator('button', { hasText: 'Projects' }).locator('[data-testid="volume-read-only"]')
      ).toHaveCount(0);

      // Inside it, what can be read still is, and nothing offers to write.
      await page.goto('/browse/Locked');
      await expect(page.getByText('readme.txt')).toBeVisible();
      await expect(page.locator('button[title="New"]')).toHaveCount(0);
      await page.goto('/browse/Projects');
      await expect(page.locator('button[title="New"]')).toBeVisible();
    }
  } finally {
    fs.chmodSync(locked, 0o755);
  }

  // The rule's folder, chosen rather than typed. The tab names the section, where
  // every page of the settings used to read "Volumes".
  await page.goto('/settings/access-control');
  await expect(page).toHaveTitle('Access Control | Explorer');
  await page.getByRole('button', { name: 'Add rule' }).click();
  const pathField = page.locator('[data-test="access-rule-path"]').last();
  await page.locator('[data-test="access-rule-browse"]').last().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('option', { name: 'Projects' }).click();
  await dialog.locator('[data-testid="storage-picker-choose-folder"]').click();
  await expect(pathField).toHaveValue('Projects');
  await expect(page.locator('[data-test="access-rule-path-warning"]')).toHaveCount(0);

  // Typed from the container's side of the mount, it names nothing — and the
  // folder meant is offered.
  await pathField.fill('mnt/Projects');
  const warning = page.locator('[data-test="access-rule-path-warning"]');
  await expect(warning).toBeVisible();
  await warning.locator('[data-test="access-rule-path-suggestion"]').click();
  await expect(pathField).toHaveValue('Projects');
  await expect(warning).toHaveCount(0);

  // Nothing of this is kept: the tests after this one expect no rules.
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.locator('[data-test="access-rule-path"]')).toHaveCount(0);
});

/**
 * No screen may hide content where nothing can scroll.
 *
 * This is the last test on purpose: it fills the installation with more than
 * fits — thirty volumes, three hundred files, a nine-hundred-line file — and
 * then looks at every screen for the shape of the defect reported as #10
 * rather than for the defect itself. That shape is content taller than its box
 * with nothing scrollable between it and the first ancestor that clips, and
 * looking for it found three more the day #10 was fixed: the search results
 * showed ten of a hundred matches, the dashboard clipped its last volumes, and
 * the sidebar could only be scrolled by a pointer that hovered it.
 *
 * A screen that does not load proves nothing, so each one names something that
 * has to be on it before it is judged.
 */
test('no screen hides content where nothing can scroll', async () => {
  const volumes = path.join(process.env.E2E_ROOT, 'volumes');
  for (let index = 1; index <= 30; index += 1) {
    const extra = path.join(volumes, `Volume-${String(index).padStart(2, '0')}`);
    fs.mkdirSync(extra, { recursive: true });
    fs.writeFileSync(path.join(extra, 'one.txt'), 'x');
  }
  for (let index = 1; index <= 300; index += 1) {
    fs.writeFileSync(path.join(volume, `many-${String(index).padStart(3, '0')}.txt`), 'x');
  }
  fs.writeFileSync(
    path.join(volume, 'wall-of-text.md'),
    Array.from({ length: 900 }, (_, line) => `line ${line + 1}`).join('\n')
  );

  // Markers that do not depend on which rows happen to be drawn: the folder
  // listing renders only what is in view and in whatever order it was last
  // sorted, so naming one file is a coin toss — any of the three hundred
  // proves the screen is there.
  const screens = [
    ['the dashboard, with thirty volumes', '/browse/', 'text=Volume-30'],
    ['a folder of three hundred files', '/browse/Projects', 'text=/many-\\d{3}\\.txt/'],
    ['the editor on a long file', '/editor/Projects/wall-of-text.md', '.cm-content'],
    ['the search results', '/search?q=many', 'text=/many-\\d{3}\\.txt/'],
    ['the accounts in the settings', '/settings/admin-users', 'text=admin@example.com'],
    ['the activity log in the settings', '/settings/activity', 'text=Activity log'],
    ['the API tokens in the settings', '/settings/account-api-tokens', 'text=New token'],
    [
      'a document at its own address',
      '/open/Projects/wall-of-text.md',
      '[data-test="preview-surface"]',
    ],
    ['the trash', '/trash', 'body'],
  ];

  for (const [what, route, marker] of screens) {
    await page.goto(route);
    // Loaded afresh rather than navigated to: the stores this page already
    // holds were filled before the volumes above existed.
    await page.reload();
    // Nothing is judged before the screen is actually there.
    await expect(page.locator(marker).first()).toBeVisible({ timeout: 15000 });
    // The pointer parked away from everything: a panel that scrolls only
    // under a hovering pointer is one a touch screen cannot scroll at all.
    await page.mouse.move(2, 2);

    const found = await page.evaluate(findUnreachableContent);
    expect(found, `${what} (${route}) hides content: ${JSON.stringify(found, null, 2)}`).toEqual(
      []
    );
  }
});

/**
 * The same question for what opens on top of a screen.
 *
 * A panel or a dialog is a box with a height of its own, which is exactly
 * where content with nowhere to go hides: the list inside it is short in the
 * seeded state of most tests and long in somebody's real installation. Each
 * one is filled with more than fits before it is looked at.
 */
test('no panel or dialog hides content where nothing can scroll', async () => {
  // Whichever row the listing drew, rather than one named in advance: it
  // renders what is in view, in the order it was last sorted.
  const aRow = () => page.getByRole('button', { name: /^Select many-/ }).first();
  const rightClick = async () => {
    await page.goto('/browse/Projects');
    await expect(aRow()).toBeVisible();
    await aRow().click({ button: 'right' });
  };

  const surfaces = [
    [
      'the info panel',
      async () => {
        await rightClick();
        // The entries of this menu are buttons, as the tests above use them.
        await page.getByRole('button', { name: 'Get Info' }).click();
      },
      '[aria-label="Info panel"]',
    ],
    [
      'the share dialog',
      async () => {
        await page.goto('/browse/Projects');
        await expect(aRow()).toBeVisible();
        await aRow().click();
        await page.getByRole('button', { name: 'Share selected item' }).click();
      },
      'role=dialog',
    ],
    [
      'the notifications panel',
      async () => {
        await page.goto('/browse/Projects');
        await page.getByRole('button', { name: 'Open notifications' }).click();
      },
      // The close button carries its label in a screen-reader span rather
      // than an attribute, so the heading is what says the panel is open.
      'role=heading[name="Notifications"]',
    ],
  ];

  for (const [what, open, marker] of surfaces) {
    await open();
    await expect(page.locator(marker).first()).toBeVisible({ timeout: 10000 });
    await page.mouse.move(2, 2);

    const found = await page.evaluate(findUnreachableContent);
    expect(found, `${what} hides content: ${JSON.stringify(found, null, 2)}`).toEqual([]);
    await page.keyboard.press('Escape');
  }
});

/**
 * And on a phone, where every box is shorter and the same content has further
 * to go. The viewport is put back afterwards whatever happens: the tests in
 * this file share one page, in order.
 */
test('nothing is hidden on a phone either', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    const screens = [
      ['the dashboard', '/browse/', 'text=Volume-30'],
      ['a folder of three hundred files', '/browse/Projects', 'text=/many-\\d{3}\\.txt/'],
      ['the editor on a long file', '/editor/Projects/wall-of-text.md', '.cm-content'],
      ['the search results', '/search?q=many', 'text=/many-\\d{3}\\.txt/'],
      ['the accounts in the settings', '/settings/admin-users', 'text=admin@example.com'],
      ['the API tokens in the settings', '/settings/account-api-tokens', 'text=New token'],
      ['the preferences in the settings', '/settings/user-preferences', 'text=Show thumbnails'],
    ];
    for (const [what, route, marker] of screens) {
      await page.goto(route);
      await page.reload();
      await expect(page.locator(marker).first()).toBeVisible({ timeout: 15000 });
      await page.mouse.move(2, 2);

      const found = await page.evaluate(findUnreachableContent);
      expect(
        found,
        `${what} (${route}) hides content on a phone: ${JSON.stringify(found, null, 2)}`
      ).toEqual([]);
    }

    /**
     * And every switch in the preferences is on the screen.
     *
     * The sweep above cannot see this one: it looks for content below the
     * bottom of its box, and a switch pushed off the right-hand edge is level
     * with the label beside it. Neither can anything that measures a container
     * — nothing between the switch and the window reported a width to scroll,
     * so by every reading the page fitted. The switches were nine hundred
     * pixels out all the same, and nothing about the screen looked broken: all
     * the labels were there.
     *
     * The preferences now carry an index of seven themes, which is a row nine
     * hundred pixels wide before it is told to scroll inside itself, and a grid
     * with no column declared is sized by what is in it.
     */
    await page.goto('/settings/user-preferences');
    await expect(page.locator('[data-test="preferences-filter"]')).toBeVisible();
    const offScreen = await page.evaluate(() => {
      const room = document.documentElement.clientWidth;
      return [...document.querySelectorAll('[role="switch"]')]
        .map((el) => ({
          preference: el.dataset.test || el.className,
          right: Math.round(el.getBoundingClientRect().right),
          room,
        }))
        .filter((one) => one.right > one.room + 1);
    });
    expect(
      offScreen,
      `the preferences keep switches off the screen on a phone: ${JSON.stringify(offScreen, null, 2)}`
    ).toEqual([]);
  } finally {
    await page.setViewportSize({ width: 1280, height: 720 });
  }
});

/**
 * A document opened and shut again and again, as fast as the clicks come.
 *
 * The same gesture in the application that `e2e/preview-detach.spec.js` drives
 * against the host on its own: open, shut, open, shut, without waiting for
 * anything to settle. Here it runs through the real screens, the real router and
 * the real preferences, which is what it takes to say the whole thing holds.
 */
test('opening and shutting documents one after another leaves nothing broken', async () => {
  fs.writeFileSync(path.join(volume, 'quick-one.md'), '# One\n');
  fs.writeFileSync(path.join(volume, 'quick-two.md'), '# Two\n');

  // In tabs, which is where it hurt: each document opens in one of ours and its
  // cross closes that tab again.
  await page.goto('/settings/user-preferences');
  const inTabs = page.locator('[data-test="browse-in-tabs"]');
  if ((await inTabs.getAttribute('aria-checked')) !== 'true') {
    await inTabs.click();
    await page.getByRole('button', { name: 'Save' }).click();
  }
  await expect(inTabs).toHaveAttribute('aria-checked', 'true');

  const surface = page.locator('[data-active="true"] [data-test="preview-surface"]');
  try {
    for (const name of ['quick-one.md', 'quick-two.md', 'quick-one.md', 'quick-two.md']) {
      await page.goto('/browse/Projects');
      await page.locator(`[title="${name}"]:not([role="tab"])`).first().dblclick();
      await expect(surface).toBeVisible();
      // Shut immediately, without waiting for anything to settle.
      await page.locator('[data-active="true"] [data-test="preview-close"]').click();
    }
  } finally {
    await page.goto('/settings/user-preferences');
    await inTabs.click();
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(inTabs).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * Nothing the page threw, in any of it.
 *
 * Last on purpose: a render that dies leaves the screen half built and takes
 * every later one with it, and no single step fails on that — what was being
 * clicked is usually still there. The whole journey is the assertion.
 */
/**
 * Shutting a document in one half of a pair.
 *
 * The reader was in a folder, opened a file from it, and shut it again. Their tab
 * never left that folder: the listing, the selection and whatever they were in the
 * middle of are all still in it. Reading the folder from the server again threw all
 * of that away in front of them — the listing went blank, a spinner, and then rows
 * again — which is the jump they reported, and the reason a press in that half
 * landed on a row that no longer existed by the time the button came up.
 *
 * So a tab coming back out of a file that is in the folder it holds is coming back,
 * and the file it was reading is what it lands on.
 */
test('a document shut in a half gives the folder back at once, on the file that was shut', async () => {
  test.slow();

  const dir = path.join(volume, 'Shut');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 200; i += 1) {
    fs.writeFileSync(path.join(dir, `row-${String(i).padStart(3, '0')}.txt`), 'shut\n');
  }
  // Sorts last, so it is only reachable from the bottom of the listing — and a
  // listing put back at the top is then plainly not where the reader was.
  fs.writeFileSync(path.join(dir, 'zz-shut.md'), '# shut\n\nand opened again\n');

  const strip = page.locator('[data-test="tab-strip"]');
  const entries = strip.locator('[data-test="tab"]');
  const panes = page.locator('[data-test="tab-pane"]');

  /** Where each half is: the row at the top of it, the pixels, and what is selected. */
  const places = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-test="tab-pane"]')].map((pane) => {
        const list = pane.querySelector('.upload-drop-target');
        const rows = [...pane.querySelectorAll('[data-keyboard-item-key]')];
        const name = (row) =>
          row?.getAttribute('title') || row?.querySelector('[title]')?.getAttribute('title') || '';
        if (!list || rows.length === 0) return { kind: 'not a listing' };
        const edge = list.getBoundingClientRect().top;
        return {
          kind: 'listing',
          top: name(rows.find((row) => row.getBoundingClientRect().bottom > edge + 4)),
          pixels: Math.round(list.scrollTop),
          onScreen: rows
            .filter((row) => row.getBoundingClientRect().top < list.getBoundingClientRect().bottom)
            .map(name),
          selected: [...pane.querySelectorAll('[data-selected="true"]')]
            .map((row) => row.getAttribute('title'))
            .filter(Boolean),
        };
      })
    );

  const scrollPane = async (index, amount) => {
    const box = await panes.nth(index).locator('.upload-drop-target').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, amount);
    await page.waitForTimeout(700);
  };

  const clickRow = async (index) => {
    const aim = await page.evaluate((half) => {
      const pane = document.querySelectorAll('[data-test="tab-pane"]')[half];
      const area = pane.querySelector('.upload-drop-target').getBoundingClientRect();
      const row = [...pane.querySelectorAll('[data-keyboard-item-key]')].find((node) => {
        const box = node.getBoundingClientRect();
        return box.top > area.top + 150 && box.bottom < area.bottom - 80;
      });
      const box = row.getBoundingClientRect();
      return {
        title:
          row.getAttribute('title') || row.querySelector('[title]')?.getAttribute('title') || '',
        x: box.x + 80,
        y: box.y + box.height / 2,
      };
    }, index);
    await page.mouse.click(aim.x, aim.y);
    await page.waitForTimeout(500);
    return aim.title;
  };

  await page.goto('/settings/user-preferences');
  const preference = page.locator('[data-test="browse-in-tabs"]');
  await preference.click();
  await page.locator('[data-test="preferences-save"]').click();
  await expect(preference).toHaveAttribute('aria-checked', 'true');
  // In the half itself, which is where the reader had it: a document in a tab of
  // its own is a different screen with a different question.
  const inNewTab = page.locator('[data-test="documents-in-new-tab"]');
  const documentsWereInNewTabs = (await inNewTab.getAttribute('aria-checked')) === 'true';
  if (documentsWereInNewTabs) {
    await inNewTab.click();
    await page.locator('[data-test="preferences-save"]').click();
  }

  try {
    await page.goto('/browse/Projects');
    const closeEvery = page.locator('[data-test="tab-close-all"]');
    if ((await closeEvery.count()) > 0) await closeEvery.click();
    await expect(entries).toHaveCount(1);

    // The same folder three times over, the last two side by side.
    await page.goto('/browse/Projects/Shut');
    await expect(page.locator('[title="row-001.txt"]').first()).toBeVisible();
    for (const copy of [1, 2]) {
      const before = await entries.count();
      expect(before, `copy ${copy} of the folder`).toBeGreaterThan(0);
      await entries.last().getByRole('tab').click({ button: 'right' });
      await page.locator('[data-test="tab-duplicate"]').click();
      await expect(entries).toHaveCount(before + 1);
    }
    await entries.last().getByRole('tab').click({ button: 'right' });
    await page.locator('[data-test="tab-show-right"]').click();
    await expect(panes).toHaveCount(2);
    await expect(panes.last().locator('[data-selected]')).toHaveCount(201);

    // The right half taken to the bottom, and the file down there opened in it.
    await scrollPane(1, 20000);
    const atTheBottom = (await places())[1];
    expect(atTheBottom.pixels).toBeGreaterThan(1000);
    expect(atTheBottom.onScreen).toContain('zz-shut.md');
    await panes.last().locator('[title="zz-shut.md"]').first().dblclick();
    await expect(page).toHaveURL(/\/(open|editor)\/Projects\/Shut\/zz-shut\.md$/);

    /**
     * Watched frame by frame from here: what the reader sees is the whole point,
     * and a listing that goes blank and comes back is not something an assertion
     * taken afterwards can see.
     */
    await page.evaluate(() => {
      window.__shut = { blank: 0, seen: 0, frame: 0 };
      const tick = () => {
        const halves = [...document.querySelectorAll('[data-test="tab-pane"]')];
        const list = halves[halves.length - 1]?.querySelector('.upload-drop-target');
        if (list) {
          window.__shut.seen += 1;
          if (list.querySelectorAll('[data-keyboard-item-key]').length === 0) {
            window.__shut.blank += 1;
          }
        }
        window.__shut.frame = requestAnimationFrame(tick);
      };
      tick();
    });

    // Shut from the half it is in, which is the one further right on screen.
    const crosses = page.locator('[data-test="preview-close"], [data-test="editor-close"]');
    const boxes = [];
    for (let i = 0; i < (await crosses.count()); i += 1) {
      const box = await crosses.nth(i).boundingBox();
      if (box) boxes.push({ i, x: box.x });
    }
    boxes.sort((a, b) => a.x - b.x);
    await crosses.nth(boxes[boxes.length - 1].i).click();
    await expect(panes.last().locator('[data-selected]')).toHaveCount(201);
    await page.waitForTimeout(800);

    const watched = await page.evaluate(() => {
      cancelAnimationFrame(window.__shut.frame);
      return { blank: window.__shut.blank, seen: window.__shut.seen };
    });
    expect(watched.seen, 'the listing was watched coming back').toBeGreaterThan(5);
    expect(watched.blank, 'the listing never went blank on the way back').toBe(0);

    // And it came back on the file that was shut, where that file was.
    const back = (await places())[1];
    expect(back.selected).toEqual(['zz-shut.md']);
    expect(back.onScreen).toContain('zz-shut.md');
    expect(back.pixels, 'not at the top, where the reader never was').toBeGreaterThan(1000);

    // A press in that half is taken, on the first press, where it was pressed.
    const chosen = await clickRow(1);
    const after = (await places())[1];
    expect(after.selected).toEqual([chosen]);
    expect(after.pixels).toBe(back.pixels);

    // The half beside it, and the tab on its own, never moved.
    expect((await places())[0].pixels).toBe(0);
    await entries.first().getByRole('tab').click();
    await expect(panes).toHaveCount(1);
    expect((await places())[0].pixels).toBe(0);
  } finally {
    if (documentsWereInNewTabs) {
      await page.goto('/settings/user-preferences');
      await inNewTab.click();
      await page.locator('[data-test="preferences-save"]').click();
      await expect(inNewTab).toHaveAttribute('aria-checked', 'true');
    }
    await page.goto('/settings/user-preferences');
    await preference.click();
    await page.locator('[data-test="preferences-save"]').click();
    await expect(preference).toHaveAttribute('aria-checked', 'false');
  }
});

/**
 * A second pane without turning tabs on.
 *
 * Which is what a file manager is for, and asking somebody to turn tabs on first is
 * asking them to accept a row of tabs they did not want. Right-click an entry →
 * **Open in a pane on the right**, and the thing is beside what they were looking at.
 *
 * There is nothing new underneath it: a pane has always been a tab, so the half the
 * strip is not drawing is a tab, and everything that makes two halves independent —
 * the listing, what is selected in it, where the reader is in it, a document's
 * session, an editor's unsaved work — is already keyed by tab. What this walks is
 * that claim: with tabs off, each half of one folder keeps its own place and its own
 * selection, a document opens in a half, an editor opens in a half and keeps its
 * line, the two swap over, and closing one leaves the other.
 */
test('a second pane opens without tabs, and holds anything a tab holds', async () => {
  test.slow();

  const dir = path.join(volume, 'Pair');
  const deeper = path.join(dir, 'Deeper');
  fs.mkdirSync(deeper, { recursive: true });
  for (let i = 1; i <= 200; i += 1) {
    fs.writeFileSync(path.join(dir, `line-${String(i).padStart(3, '0')}.txt`), 'pair\n');
    fs.writeFileSync(path.join(deeper, `deep-${String(i).padStart(3, '0')}.txt`), 'deeper\n');
  }
  fs.writeFileSync(path.join(dir, 'zz-read.md'), '# read me\n\nin a pane\n');
  fs.writeFileSync(
    path.join(dir, 'zz-write.txt'),
    Array.from({ length: 400 }, (_, line) => `line ${line + 1} to edit`).join('\n')
  );

  const panes = page.locator('[data-test="tab-pane"]');
  const strip = page.locator('[data-test="tab-strip"]');

  const places = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-test="tab-pane"]')].map((pane) => {
        const list = pane.querySelector('.upload-drop-target');
        const rows = [...pane.querySelectorAll('[data-keyboard-item-key]')];
        const name = (row) =>
          row?.getAttribute('title') || row?.querySelector('[title]')?.getAttribute('title') || '';
        const editor = pane.querySelector('.cm-scroller');
        if (editor) {
          const edge = editor.getBoundingClientRect().top;
          const first = [...pane.querySelectorAll('.cm-line')].find(
            (one) => one.getBoundingClientRect().bottom > edge + 4
          );
          return { kind: 'editor', line: first?.textContent?.slice(0, 24) ?? '' };
        }
        if (!list || rows.length === 0) return { kind: 'not a listing' };
        const edge = list.getBoundingClientRect().top;
        return {
          kind: 'listing',
          top: name(rows.find((row) => row.getBoundingClientRect().bottom > edge + 4)),
          pixels: Math.round(list.scrollTop),
          selected: [...pane.querySelectorAll('[data-selected="true"]')]
            .map((row) => row.getAttribute('title'))
            .filter(Boolean),
        };
      })
    );

  const scrollPane = async (index, amount) => {
    const box = await panes
      .nth(index)
      .locator('.upload-drop-target, .cm-scroller')
      .first()
      .boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, amount);
    await page.waitForTimeout(700);
  };

  const clickRow = async (index) => {
    const aim = await page.evaluate((half) => {
      const pane = document.querySelectorAll('[data-test="tab-pane"]')[half];
      const area = pane.querySelector('.upload-drop-target').getBoundingClientRect();
      const row = [...pane.querySelectorAll('[data-keyboard-item-key]')].find((node) => {
        const box = node.getBoundingClientRect();
        return box.top > area.top + 150 && box.bottom < area.bottom - 80;
      });
      const box = row.getBoundingClientRect();
      return {
        title:
          row.getAttribute('title') || row.querySelector('[title]')?.getAttribute('title') || '',
        x: box.x + 80,
        y: box.y + box.height / 2,
      };
    }, index);
    await page.mouse.click(aim.x, aim.y);
    await page.waitForTimeout(400);
    return aim.title;
  };

  /** Right-click an entry in a pane and take the entry that opens one beside it. */
  const openBeside = async (index, title) => {
    await panes.nth(index).locator(`[title="${title}"]`).first().click({ button: 'right' });
    await page.getByText('Open in a pane on the right').click();
    await page.waitForTimeout(900);
  };

  await page.goto('/browse/Projects/Pair');
  // Tabs off, which is the whole point: no strip at all.
  await expect(strip).toHaveCount(0);
  await expect(panes).toHaveCount(1);
  await expect(page.locator('[title="line-001.txt"]').first()).toBeVisible();

  // A folder beside the one it is in, from the menu on the folder itself.
  await openBeside(0, 'Deeper');
  await expect(panes).toHaveCount(2);
  // Still no strip: a pane is not a row of tabs.
  await expect(strip).toHaveCount(0);
  await expect(panes.last().locator('[data-selected]')).toHaveCount(200);
  await expect(panes.last().locator('[title="deep-001.txt"]').first()).toBeVisible();

  // Two listings, each with its own place and its own selection.
  await scrollPane(1, 20000);
  const atTheBottom = (await places())[1];
  expect(atTheBottom.pixels).toBeGreaterThan(1000);
  const chosenRight = await clickRow(1);
  const chosenLeft = await clickRow(0);
  const both = await places();
  expect(both[0].pixels, 'the half nobody scrolled is still at the top').toBe(0);
  expect(both[0].selected).toEqual([chosenLeft]);
  expect(both[1].pixels).toBe(atTheBottom.pixels);
  expect(both[1].selected).toEqual([chosenRight]);
  expect(chosenLeft).not.toBe(chosenRight);

  /**
   * A document in the pane beside the listing.
   *
   * The reader walks to the bottom of the left pane first, because that is where the
   * file is and because a reader opens what they can see — and because reaching for a
   * row that is off screen scrolls the pane to it, which would move the very place
   * being measured here.
   */
  await scrollPane(0, 20000);
  const leftWas = (await places())[0];
  expect(leftWas.pixels).toBeGreaterThan(1000);
  await openBeside(0, 'zz-read.md');
  await expect(page).toHaveURL(/\/(open|editor)\/Projects\/Pair\/zz-read\.md$/);
  await expect(panes).toHaveCount(2);

  // And the listing beside it has not moved from where its reader left it.
  const besideDocument = (await places())[0];
  expect(besideDocument.pixels).toBe(leftWas.pixels);
  expect(besideDocument.selected).toEqual(['zz-read.md']);

  // A press in that listing is taken, on the first press, and moves nothing.
  const afterDocument = await clickRow(0);
  const pressed = (await places())[0];
  expect(pressed.selected).toEqual([afterDocument]);
  expect(pressed.pixels).toBe(leftWas.pixels);

  // The text editor in a pane, scrolled, and still on its line after the swap.
  await openBeside(0, 'zz-write.txt');
  await expect(panes.last().locator('.cm-content')).toContainText('to edit');
  await scrollPane(1, 1500);
  const placed = (await places())[1];
  expect(placed.kind).toBe('editor');
  expect(placed.line).not.toBe('');

  // Swapped over: the editor is on the left, the listing on the right, and the
  // editor is on the line it was left on.
  await panes.first().locator('[data-test="pane-swap"]').click();
  await page.waitForTimeout(900);
  const swapped = await places();
  expect(swapped[0].kind).toBe('editor');
  expect(swapped[1].kind).toBe('listing');
  await expect.poll(async () => (await places())[0].line).toBe(placed.line);

  // And closing one leaves the other, with nothing kept behind it.
  await panes.first().locator('[data-test="pane-close"]').click();
  await page.waitForTimeout(900);
  await expect(panes).toHaveCount(1);
  await expect(strip).toHaveCount(0);
  expect((await places())[0].kind).toBe('listing');
});

/**
 * A whole shared folder, walked by somebody with no account.
 *
 * Everything a visitor touches now lives under `/share/<token>/` — the listing, a
 * subfolder, a file read in the viewer, a file opened in the editor. It used to
 * wander into `/browse/share/<token>` and `/open/…`, which is the prefix of the
 * signed-in application: anybody putting an authentication proxy in front of this
 * had to name half of it to let a public link through, and `/open/…` asked for an
 * account outright, so a share holding anything with a preview offered the file in
 * its listing and refused to open it.
 *
 * So this walks the whole of it and watches the address at every step.
 */
test('a shared folder is browsed, read and edited without ever leaving the share', async ({
  browser,
}) => {
  test.slow();

  const dir = path.join(volume, 'Handout');
  fs.mkdirSync(path.join(dir, 'Deeper'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'readme.md'), '# Handout\n\nread me\n');
  fs.writeFileSync(path.join(dir, 'Deeper', 'inside.txt'), 'inside the subfolder\n');
  // A real one-pixel image, so the viewer's own plugin claims it.
  fs.writeFileSync(
    path.join(dir, 'picture.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
  );

  /**
   * One save, so the shared file has a history for the visitor to open. The
   * Versions panel is drawn over a share's listing like any other, and
   * everything it asks is `/api/versions/…` — an address that was served under
   * no share's prefix, so the panel opened in a share and answered 404.
   */
  await page.goto('/editor/Projects/Handout/Deeper/inside.txt');
  const handout = page.locator('.cm-content');
  await expect(handout).toContainText('inside the subfolder');
  await handout.click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('inside the subfolder, said twice');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect
    .poll(() => fs.readFileSync(path.join(dir, 'Deeper', 'inside.txt'), 'utf8'))
    .toBe('inside the subfolder, said twice');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select Handout' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();
  const dialog = page.getByRole('dialog');
  // This share shows its history, which is its owner's decision and off by
  // default on a link for anyone.
  await dialog.locator('[data-test="share-versions-visible"]').check();
  await dialog.locator('[data-test="share-versions-download"]').check();
  await dialog.getByRole('button', { name: 'Create Share Link' }).click();
  const link = await dialog.locator('input[readonly]').first().inputValue();
  const token = link.split('/share/')[1];
  await page.keyboard.press('Escape');

  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await stranger.newPage();
    /** Every address this visitor is ever on, so none of them can wander off. */
    const visited = [];
    visitor.on('framenavigated', (frame) => {
      if (frame === visitor.mainFrame()) visited.push(new URL(frame.url()).pathname);
    });

    /**
     * Everything the application asks the server for on this visitor's behalf.
     *
     * A visitor with no account has no favourites, no volumes, and no session —
     * so asking is at best wasted and at worst shown to them: behind an
     * authentication proxy that lets the share through and nothing else, each of
     * those is a refusal the reader is handed. Five arrived on one page load.
     */
    const asked = [];
    visitor.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/')) asked.push(pathname);
    });

    await visitor.goto(link);

    // The listing of the shared folder, under the share's own prefix.
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/$`));
    await expect(visitor.locator('[title="readme.md"]').first()).toBeVisible();
    await expect(visitor.locator('[title="Deeper"]').first()).toBeVisible();

    // Into a subfolder, and back out again.
    await visitor.locator('[title="Deeper"]').first().dblclick();
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/Deeper$`));
    await expect(visitor.locator('[title="inside.txt"]').first()).toBeVisible();
    await visitor.goBack();
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/$`));

    /**
     * A file read in the viewer.
     *
     * Without tabs the viewer is a surface over the listing rather than an address,
     * which is what it has always been — so what is asked here is that a visitor
     * with no account reaches it at all, and is not sent to a sign-in screen on the
     * way. The address it *does* have, for whoever browses in tabs, is walked by
     * the journey that opens a shared document in one.
     */
    const [served] = await Promise.all([
      // The viewer reads through the share's own prefix — `/api/share/<token>/preview`
      // — which is the same handler, behind a gate that checks the visitor holds a
      // session for this share. It used to read `/api/preview`, the whole instance's,
      // which is a path nobody can open in front of an authentication proxy.
      visitor.waitForResponse((response) => response.url().includes(`/api/share/${token}/preview`)),
      visitor.locator('[title="picture.png"]').first().dblclick(),
    ]);
    // The bytes actually came through the share, for somebody with no account.
    expect(served.status(), `the viewer was answered ${served.status()}`).toBeLessThan(400);
    await expect(visitor.locator('[data-test="preview-surface"]')).toHaveCount(1);
    // Not sent to the sign-in screen on the way — which is what `/open/…` asking
    // for an account did. The guest banner in the sidebar says "Sign In" too, so
    // what is asked is the address rather than the words on the page.
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/`));
    await visitor.keyboard.press('Escape');

    /**
     * And a file opened in the editor, which does have an address.
     *
     * A file with a preview opens in the surface above; the editor is where one
     * without goes — so this is the plain text file inside the subfolder, which
     * also says the inner path survives the move.
     */
    await visitor.locator('[title="Deeper"]').first().dblclick();
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/Deeper$`));

    /**
     * The earlier version of a shared file, from the panel its mark opens.
     *
     * Drawn over a share's listing like any other, and everything it asks is
     * `/api/versions/…` — an address that was served under no share's prefix, so
     * the panel opened here and answered 404. What it may show is the share's own
     * decision, which this one made when it was created.
     */
    const mark = visitor
      .locator('.group\\/item')
      .filter({ has: visitor.locator('[aria-label="Select inside.txt"]') })
      .locator('[data-test="version-mark"]');
    await expect(mark).toHaveText('1');
    const [history] = await Promise.all([
      visitor.waitForResponse((response) =>
        response.url().includes(`/api/share/${token}/versions`)
      ),
      mark.click(),
    ]);
    expect(history.status(), `the history was answered ${history.status()}`).toBe(200);
    const versions = visitor.getByRole('dialog', { name: 'File versions' });
    await expect(versions).toContainText('inside.txt');
    const rows = versions.locator('[data-test="version-row"]');
    await expect(rows).toHaveCount(1);

    /**
     * And that version against the file as it is now, which the panel offers for
     * anything that reads as lines of text.
     *
     * A comparison is a page, and its page was `/compare` — the signed-in
     * application's, which asks for an account: the offer sent a visitor with no
     * account to the sign-in screen. It is one of the share's own pages now, which
     * the check below this walk holds for every address visited.
     */
    await rows.first().locator('[data-test="version-menu"]').click({ timeout: 5000 });
    await versions.locator('[data-test="version-action-compare"]').click({ timeout: 5000 });
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/compare\\?`));
    await expect(visitor.locator('[data-test="compare"]')).toBeVisible();
    await expect(visitor.locator('[data-test="compare-names"]')).toContainText('inside.txt');
    // Both sides came through the share: the version, and the file as it is now.
    await expect(visitor.locator('[data-test="compare-count"]')).toBeVisible();

    await visitor.goBack();
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/Deeper$`));
    // The panel is still open behind the comparison — it belongs to the window
    // rather than to an address — and it covers the row opened next.
    await visitor.keyboard.press('Escape');
    await expect(versions).toHaveCount(0);

    await visitor.locator('[title="inside.txt"]').first().dblclick();
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/editor/Deeper/inside\\.txt$`));
    await expect(visitor.locator('.cm-content')).toContainText('inside the subfolder, said twice');

    // Not one address outside the share, at any point.
    const strayed = visited.filter((address) => !address.startsWith(`/share/${token}`));
    expect(strayed, `addresses outside the share: ${strayed.join(', ')}`).toEqual([]);

    /**
     * And every one of those requests stayed under the share's prefix.
     *
     * The list rather than a handful of names: a proxy that lets the link
     * through lets `/api/share/<token>/…` through and nothing else, so one
     * request addressed anywhere else is one thing that does not work.
     */
    const outside = [
      ...new Set(
        asked.filter(
          (address) =>
            !address.startsWith(`/api/share/${token}`) &&
            // The one thing every page asks before anything else, to find out
            // whether anybody is signed in. It answers a visitor too.
            address !== '/api/auth/status'
        )
      ),
    ];
    expect(outside, `asked outside the share: ${outside.join(', ')}`).toEqual([]);

    // And nothing was asked of the server that only an account could answer.
    const forAnAccountOnly = asked.filter((p) => p === '/api/favorites' || p === '/api/volumes');
    expect(forAnAccountOnly, `asked on a guest's behalf: ${forAnAccountOnly.join(', ')}`).toEqual(
      []
    );

    // And the address a share used to have still arrives, for links already sent.
    await visitor.goto(`/browse/share/${token}/Deeper`);
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/Deeper$`));
    await expect(visitor.locator('[title="inside.txt"]').first()).toBeVisible();
  } finally {
    await stranger.close();
  }
});

/**
 * A folder shared so that somebody can put something in it.
 *
 * The point of such a link is the upload, and the upload is the part that had
 * never been walked here. Two files, because they do not travel the same way: a
 * small one goes out as a single request, and one too big for that is refused
 * for its size and the uploader switches itself to chunks. The bench puts a
 * ceiling on a single request for exactly this reason — see `serve.mjs` — since
 * a real instance meets one at its proxy and the default here is 64 GiB, which
 * would mean the switch is never taken.
 *
 * What is asserted is the *address*, not only the outcome. There is no
 * authentication proxy in front of this server, so a request addressed to the
 * application's own `/api/upload/tus` instead of the share's answers perfectly
 * well here and fails only in production — which is precisely what happened:
 * the resumable uploader's endpoint is set in two places and only one of them
 * carried the share's prefix, so a visitor's large file was refused for its
 * size, switched to chunks, and the chunks went where a proxy answers 401.
 *
 * And no refusal of any kind, because a visitor who is refused anything is
 * shown it — a file arrived, and two "Request failed with status 401" appeared
 * beside it, from a request made on their behalf that should never have been
 * made at all.
 */
test('a visitor fills a shared folder, in one piece and in chunks, without ever being refused', async ({
  browser,
}) => {
  // Two uploads, and the second one is refused for its size before it can go
  // out again in chunks: more than the thirty seconds a test gets by default.
  test.setTimeout(120_000);

  const dir = path.join(volume, 'Dropbox');
  fs.mkdirSync(dir, { recursive: true });

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select Dropbox' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Read & Write' }).click();
  await dialog.getByRole('button', { name: 'Create Share Link' }).click();
  const link = await dialog.locator('input[readonly]').first().inputValue();
  const token = link.split('/share/')[1];
  await page.keyboard.press('Escape');

  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await stranger.newPage();

    /** Where everything this visitor's browser asks for is addressed. */
    const asked = [];
    visitor.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/')) asked.push(pathname);
    });

    /** And every refusal, which is the half a reader is actually shown. */
    const refusals = [];
    visitor.on('response', (response) => {
      const { pathname } = new URL(response.url());
      if (!pathname.startsWith('/api/')) return;
      if ([401, 403, 404, 413].includes(response.status())) {
        refusals.push(`${response.status()} ${pathname}`);
      }
    });

    await visitor.goto(link);
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/$`));

    const sendFile = async (name, contents) => {
      await visitor.getByRole('button', { name: 'New' }).click();
      const [chooser] = await Promise.all([
        visitor.waitForEvent('filechooser'),
        visitor.getByRole('button', { name: 'Upload File' }).click(),
      ]);
      await chooser.setFiles({ name, mimeType: 'application/octet-stream', buffer: contents });
      // The disk, not the listing: the listing can show what the client expects.
      await expect
        .poll(
          () =>
            fs.existsSync(path.join(dir, name)) ? fs.statSync(path.join(dir, name)).size : null,
          {
            timeout: 30_000,
          }
        )
        .toBe(contents.length);
    };

    // Under the ceiling on one request: a single one carries it.
    await sendFile('in-one-piece.txt', Buffer.from('a visitor left this\n'));

    // Over it, and over the size at which a direct upload is worth watching,
    // so the refusal is seen and the switch is taken.
    await sendFile('in-chunks.bin', Buffer.alloc(9 * 1024 * 1024, 7));

    // Not one address outside the share, which is what a proxy lets through.
    const outside = [
      ...new Set(
        asked.filter(
          (address) => !address.startsWith(`/api/share/${token}`) && address !== '/api/auth/status'
        )
      ),
    ];
    expect(outside, `asked outside the share:\n${outside.join('\n')}`).toEqual([]);

    /**
     * And not one refusal that means "you may not".
     *
     * 401, 403 and 404 are the ones a visitor must never meet: each is the
     * application asking for something on their behalf that they cannot have,
     * and each is shown to them as a red error beside whatever they were doing.
     *
     * 413 is different and is allowed once, on the direct attempt: it is how
     * the uploader learns that a single request will not get through here. It
     * is the signal the switch to chunks is made of, not a failure — the file
     * it was refused for is on the disk above, in chunks, which is the whole
     * point. Allowed only there: a 413 anywhere else would mean a chunk was
     * refused too, and then nothing gets through at all.
     */
    const mayNot = [...new Set(refusals)].filter((line) => !line.startsWith('413 '));
    expect(mayNot, `refused:\n${mayNot.join('\n')}`).toEqual([]);

    const tooLarge = [...new Set(refusals)].filter((line) => line.startsWith('413 '));
    expect(tooLarge, `a chunk was refused for its size:\n${tooLarge.join('\n')}`).toEqual([
      `413 /api/share/${token}/upload`,
    ]);
  } finally {
    await stranger.close();
  }
});

/**
 * Nobody gets in without a reason, and the reason is checked where it counts.
 *
 * Moving a share to its own prefix moves which *addresses* a visitor walks; it must
 * move nothing about who may see what. The rooms are guest routes rather than public
 * ones, so the router still asks `resolveShareAccess` before drawing any of them —
 * and behind that the server asks again for every byte, which is the gate that
 * actually holds: a browser is the visitor's, and anything decided only in it is
 * decided by them.
 *
 * So this walks straight at the rooms, with no session, with somebody else's
 * session, and with a token that names nothing — and asks the server directly,
 * where no screen can soften the answer.
 */
test('a share lets nobody in without a reason, whatever address they walk at', async ({
  browser,
}) => {
  test.slow();

  const open = path.join(volume, 'Open');
  const locked = path.join(volume, 'Locked');
  fs.mkdirSync(open, { recursive: true });
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(open, 'public.txt'), 'anybody may read this\n');
  fs.writeFileSync(path.join(locked, 'secret.txt'), 'not for everybody\n');

  const shareOf = async (name, password) => {
    await page.goto('/browse/Projects');
    await page.getByRole('button', { name: `Select ${name}` }).click();
    await page.getByRole('button', { name: 'Share selected item' }).click();
    const dialog = page.getByRole('dialog');
    if (password) {
      // The field appears only once the protection is asked for.
      await dialog.getByText('Password protect').click();
      await dialog.locator('input[type="password"]').first().fill(password);
    }
    await dialog.getByRole('button', { name: 'Create Share Link' }).click();
    const link = await dialog.locator('input[readonly]').first().inputValue();
    await page.keyboard.press('Escape');
    return link.split('/share/')[1];
  };

  const openToken = await shareOf('Open', '');
  const lockedToken = await shareOf('Locked', 'correct-horse-battery');

  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await stranger.newPage();

    /**
     * What the server actually hands over, with whatever this visitor is carrying.
     *
     * The body rather than the status, because a refusal here is not always a 4xx:
     * the server answers some of them by sending the visitor to the door, and a
     * `fetch` follows that and comes back 200 with a page of HTML. What matters is
     * not the number — it is whether the thing being guarded came out.
     */
    const asksFor = (address) =>
      visitor.evaluate(async (url) => {
        const answer = await fetch(url, { headers: { Accept: 'application/json' } });
        return { status: answer.status, body: (await answer.text()).slice(0, 4000) };
      }, address);

    // In through the door of the open share, the way anybody arrives: that is the
    // setup, and a setup must not lean on the thing being tested. What it gives
    // this visitor is a real guest session — for *that* share.
    await visitor.goto(`/share/${openToken}`);
    await expect(visitor.locator('[title="public.txt"]').first()).toBeVisible();

    // A token that names nothing hands nothing over.
    expect((await asksFor('/api/share/doesnotexist/browse/')).body).not.toContain('public.txt');

    /**
     * The password-protected share, walked straight at.
     *
     * Not the door — the rooms, one by one, which is what a prefix move could have
     * quietly opened. Each of them has to land on the door instead.
     */
    for (const address of [
      `/share/${lockedToken}/browse/`,
      `/share/${lockedToken}/browse/Deeper`,
      `/share/${lockedToken}/open/secret.txt`,
      `/share/${lockedToken}/editor/secret.txt`,
    ]) {
      await visitor.goto(address);
      await expect(
        visitor.locator('input[type="password"]'),
        `${address} drew no password prompt`
      ).toBeVisible();
      await expect(visitor.locator('[title="secret.txt"]')).toHaveCount(0);
      await expect(visitor.locator('.cm-content')).toHaveCount(0);
    }

    /**
     * And the session this visitor is carrying is for the other share.
     *
     * It is a real, valid guest session — the open share let them in and wrote it
     * down. It must not open the locked one: a session names the share it was given
     * for, and the server checks that rather than merely that one exists.
     */
    const secret = 'not for everybody';
    expect((await asksFor(`/api/share/${lockedToken}/browse/`)).body).not.toContain('secret.txt');
    expect((await asksFor(`/api/share/${lockedToken}/file/secret.txt`)).body).not.toContain(secret);
    expect((await asksFor(`/api/share/${lockedToken}/editor/secret.txt`)).body).not.toContain(
      secret
    );
    // Including the two endpoints the viewer itself reads through, which a move of
    // the *addresses* could never have changed and must not have.
    const inner = encodeURIComponent(`share/${lockedToken}/secret.txt`);
    expect((await asksFor(`/api/preview?path=${inner}`)).body).not.toContain(secret);
    expect((await asksFor(`/api/raw?path=${inner}`)).body).not.toContain(secret);

    // The open one still answers them, so the refusals above are about the share
    // and not about this visitor being refused everything.
    const allowed = await asksFor(`/api/share/${openToken}/browse/`);
    expect(allowed.status).toBeLessThan(400);
    expect(allowed.body).toContain('public.txt');

    // The old addresses are no shortcut either: they redirect into the same rooms.
    await visitor.goto(`/browse/share/${lockedToken}`);
    await expect(visitor.locator('input[type="password"]')).toBeVisible();
    await expect(visitor.locator('[title="secret.txt"]')).toHaveCount(0);
  } finally {
    await stranger.close();
  }
});

/**
 * The mark on the row a reader is on, where the list begins.
 *
 * It was a ring drawn *outside* the row's box — three pixels of it — and the list
 * begins exactly where the toolbar above it ends. That toolbar is sticky and paints
 * over whatever passes under it, and in the detail view so does the row of column
 * headings, so the top of the mark on the first row was painted over: a rectangle
 * open along the top, in every view and in a share as much as anywhere.
 *
 * It is drawn inside the row now, which is the one place nothing can cover it. And
 * nothing had to move to make room, which is the other half of this: the first row
 * still begins where the list does.
 */
test('the mark on the first row cannot be painted over by what sits above', async () => {
  // Photos view draws only photos, so there has to be one to select.
  fs.writeFileSync(
    path.join(volume, 'snap.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64'
    )
  );
  await page.goto('/browse/Projects');
  const wasOn = await page.evaluate(
    () => document.querySelector('[data-test="listing"]')?.dataset?.view
  );

  try {
    // Every view, because each one draws its own selected state and the mark a
    // reader presses is whatever that view paints: photos was reported (nxzai#500)
    // with the other two, and it was the one still painting outside its box.
    for (const view of ['Grid view', 'Column view', 'List view', 'Photos view']) {
      await page.getByRole('button', { name: view }).click();
      const first = page.locator('[data-keyboard-item-key]').first();
      await expect(first).toBeVisible();
      await first.click();

      const drawn = await page.evaluate(() => {
        const listing = document.querySelector('[data-test="listing"]');
        const item = document.querySelector('[data-keyboard-item-key]');
        const heading = listing.querySelector('.sticky');
        const above = heading
          ? heading.getBoundingClientRect().bottom
          : listing.closest('.overflow-auto').getBoundingClientRect().top;
        // A box-shadow is a list, and the ring utilities leave fully transparent
        // layers in it; only the ones that paint something are a mark.
        const painting = (el) =>
          getComputedStyle(el)
            .boxShadow.split(/,(?![^(]*\))/)
            .map((layer) => layer.trim())
            .filter((layer) => layer && layer !== 'none' && !layer.includes('rgba(0, 0, 0, 0)'));
        // The row carries the mark for the row a reader is on; the view's own
        // selected state is on whatever element inside it says so.
        const subjects = [item, ...item.querySelectorAll('[data-selected="true"]')];
        return {
          marks: subjects.flatMap((el) =>
            painting(el).map((layer) => ({ what: el.className.slice(0, 40), layer }))
          ),
          room: item.getBoundingClientRect().top - above,
        };
      });

      // Drawn within the row rather than around it, which is what keeps it out
      // from under the toolbar — and the row did not move down to make room.
      expect(drawn.marks.length, `${view}: nothing marks the row`).toBeGreaterThan(0);
      for (const { what, layer } of drawn.marks) {
        expect(layer, `${view}: ${what} paints its mark outside the row`).toContain('inset');
      }
      expect(drawn.room, `${view}: the first row was moved down to make room`).toBeLessThan(3);
    }
  } finally {
    // These journeys share one page, and a view left switched is the next test's
    // — which this loop made sharper by ending on photos, where everything that
    // is not a photo is not drawn at all. A folder is then invisible, and the
    // next test waits ninety seconds for a row that will never come. So there is
    // always a view to go back to, and the restoring is checked rather than
    // fired and hoped for.
    const back = {
      grid: 'Grid view',
      tab: 'Column view',
      list: 'List view',
      photos: 'Photos view',
    };
    const restore = back[wasOn] ?? 'List view';
    await page.getByRole('button', { name: restore }).click();
    await expect(page.locator('[data-keyboard-item-key]').first()).toBeVisible();
  }
});

/**
 * Folders ahead of files, or one list — the reader's own choice (nxzai#495).
 *
 * Bucketing folders first is what a listing program has always done, and it is
 * wrong for somebody whose new work arrives as both: sorted by date with the
 * newest first, today's files sit below folders from months ago, under a heading
 * that says they are sorted newest first.
 *
 * Walked rather than only unit-tested because the chain is long — a switch in
 * the settings, a value stored on the account, a store that reads it, and the one
 * place a listing is arranged — and every link of it is somewhere else.
 */
/**
 * Choosing a theme in the preferences does not throw the screen away.
 *
 * The list beside the preferences writes the chosen theme into the address, and
 * a pane keyed its screen on the whole address — so a fragment, which is *where
 * in this page* by definition, read as another page. The screen was torn down
 * and built again on every click: the filter somebody had typed, the expiry they
 * were halfway through and the switches they had changed and not yet saved all
 * went, silently. What they saw of it was the header jumping.
 *
 * Everything here is state that exists only on this screen, which is what makes
 * it the assertion: nothing of it survives a rebuild.
 */
test('choosing a theme in the preferences keeps what the screen was in the middle of', async () => {
  await page.goto('/settings/user-preferences');
  const filter = page.locator('[data-test="preferences-filter"]');
  const expiry = page.locator('input[type="number"]');
  await expect(filter).toBeVisible();

  await expiry.fill('9');
  const save = page.getByRole('button', { name: 'Save' });
  await expect(save).toBeVisible();

  await page.locator('[data-test="preferences-jump-tabs"]').click();
  await expect(page).toHaveURL(/#tabs$/);

  await expect(expiry).toHaveValue('9');
  await expect(save).toBeVisible();

  // And what was typed to narrow the list down is still narrowing it.
  await filter.fill('thumbnail');
  await page.locator('[data-test="preferences-jump-display"]').click();
  await expect(filter).toHaveValue('thumbnail');

  await filter.fill('');
  await page.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByRole('button', { name: 'Save' })).toHaveCount(0);
});

test('folders can be mixed into the listing instead of bucketed ahead of it', async () => {
  test.slow();

  const dir = path.join(volume, 'Mixed');
  fs.mkdirSync(path.join(dir, 'bbb'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'aaa.txt'), 'first by name\n');
  fs.writeFileSync(path.join(dir, 'ccc.txt'), 'last by name\n');

  const namesInOrder = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-keyboard-item-key]')]
        .map(
          (row) =>
            row.getAttribute('title') || row.querySelector('[title]')?.getAttribute('title') || ''
        )
        .filter(Boolean)
    );

  const setFoldersFirst = async (on) => {
    await page.goto('/settings/user-preferences');
    const toggle = page.locator('[data-test="folders-first"]');
    if ((await toggle.getAttribute('aria-checked')) !== String(on)) {
      await toggle.click();
      await page.locator('[data-test="preferences-save"]').click();
    }
    await expect(toggle).toHaveAttribute('aria-checked', String(on));
  };

  try {
    // As every listing has always looked: the folder first, whatever its name.
    await page.goto('/browse/Projects/Mixed');
    await expect(page.locator('[title="aaa.txt"]').first()).toBeVisible();
    expect(await namesInOrder()).toEqual(['bbb', 'aaa.txt', 'ccc.txt']);

    // Turned off, the folder takes its place by name like anything else.
    await setFoldersFirst(false);
    await page.goto('/browse/Projects/Mixed');
    await expect(page.locator('[title="aaa.txt"]').first()).toBeVisible();
    expect(await namesInOrder()).toEqual(['aaa.txt', 'bbb', 'ccc.txt']);

    // And the choice is the account's: it is still there on the next visit.
    await page.reload();
    await expect(page.locator('[title="aaa.txt"]').first()).toBeVisible();
    expect(await namesInOrder()).toEqual(['aaa.txt', 'bbb', 'ccc.txt']);
  } finally {
    await setFoldersFirst(true);
  }
});

/**
 * The whole of a share, from behind a front door that lets nothing else past.
 *
 * Somebody running this behind an authentication proxy opens one hole in it for
 * public links, and that hole is a list of path prefixes. The list is only short
 * if everything a visitor's browser asks for is under one of them — so this walks
 * a visitor through the share with every other address refused, exactly as the
 * proxy would refuse it, and collects what was asked outside the hole.
 *
 * The hole is the three prefixes the application claims are enough: the share's
 * pages, the share's API, and the build's own files.
 */
/**
 * A zip holding one file, stored rather than deflated.
 *
 * Written by hand so a journey can put a real archive on the disk without
 * running anything: the reader opens what the server can list, and a fixture
 * that is not a zip proves nothing about either.
 */
const storedZip = (name, content) => {
  const data = Buffer.from(content);
  const nameBytes = Buffer.from(name);
  const crcTable = [...Array(256)].map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  crc = (crc ^ 0xffffffff) >>> 0;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(local.length + nameBytes.length + data.length, 16);

  return Buffer.concat([local, nameBytes, data, central, nameBytes, end]);
};

test('a visitor reaches all of a share from behind a front door', async ({ browser }) => {
  test.slow();

  const dir = path.join(volume, 'Doorway');
  fs.mkdirSync(path.join(dir, 'Inner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'behind the door\n');
  fs.writeFileSync(path.join(dir, 'readme.md'), '# Behind the door\n\nread me\n');
  fs.writeFileSync(path.join(dir, 'Inner', 'deep.txt'), 'deeper still\n');
  // A real zip, so the archive reader opens it rather than offering a download:
  // one stored (uncompressed) entry, written by hand so nothing has to be run.
  fs.writeFileSync(path.join(dir, 'bundle.zip'), storedZip('inside.txt', 'in the archive\n'));
  fs.writeFileSync(
    path.join(dir, 'picture.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
  );

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select Doorway' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Create Share Link' }).click();
  const link = await dialog.locator('input[readonly]').first().inputValue();
  const token = link.split('/share/')[1];
  await page.keyboard.press('Escape');

  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await stranger.newPage();

    /** What the visitor asked for that the door would have turned away. */
    const refused = [];
    const letThrough = (pathname) =>
      pathname.startsWith('/share/') ||
      pathname.startsWith('/api/share/') ||
      pathname.startsWith('/assets/');

    /**
     * The one the application asks for and goes on without.
     *
     * Whether anybody is signed in cannot be answered to somebody the proxy has
     * not let in, and the honest answer for them is "nobody" — which is what the
     * application falls back to, quietly.
     *
     * The feature flags and the branding were on this list, and falling back was
     * not good enough for them: whether this installation has an office editor at
     * all is one of those flags, so a share holding a spreadsheet offered no way
     * to open it and nothing happened when somebody clicked. Both are answered to
     * anybody at their own addresses already, so they are answered under the
     * share's prefix as well — and this fails if either goes back outside it.
     */
    const doesWithout = new Set(['/api/auth/status']);

    await stranger.route('**/*', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (letThrough(pathname)) return route.continue();
      refused.push(pathname);
      return route.fulfill({
        status: 401,
        contentType: 'text/html',
        body: '<html><body>Authentication required</body></html>',
      });
    });

    await visitor.goto(link);
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/browse/$`));
    await expect(visitor.locator('[title="notes.txt"]').first()).toBeVisible();

    // Into the subfolder and back.
    await visitor.locator('[title="Inner"]').first().dblclick();
    await expect(visitor.locator('[title="deep.txt"]').first()).toBeVisible();
    await visitor.goBack();
    await expect(visitor.locator('[title="notes.txt"]').first()).toBeVisible();

    // Read in the viewer.
    //
    // Waited for by what the viewer itself draws, not by the surface around it:
    // the surface is there the moment the plugin is asked for, while its component
    // is still being fetched — so a key pressed against the surface alone is a key
    // pressed at nothing.
    await visitor.locator('[title="picture.png"]').first().dblclick();
    const viewer = visitor.locator('[data-test="preview-surface"]');
    await expect(viewer.getByRole('heading', { name: 'picture.png' })).toBeVisible();
    await visitor.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    /**
     * What is inside an archive, without unpacking it.
     *
     * Reading one needs 7-Zip on the server, which a developer's machine may not
     * have — so what is always asked of this walk is the address, which is what
     * this journey is about. Where the server can read archives, the entry itself
     * is read too.
     */
    const [listed] = await Promise.all([
      visitor.waitForResponse((response) => response.url().includes('/archive/list')),
      visitor.locator('[title="bundle.zip"]').first().dblclick(),
    ]);
    await expect(visitor.locator('[data-testid="archive-preview"]')).toBeVisible();
    expect(new URL(listed.url()).pathname).toBe(`/api/share/${token}/archive/list`);

    const archiveReadable = listed.status() === 200;
    if (archiveReadable) {
      await visitor.getByText('inside.txt').first().click();
      await expect(visitor.locator('[data-testid="archive-reader-text"]')).toContainText(
        'in the archive'
      );
    }
    // By the dialog's own control rather than a key: reading an entry puts the
    // focus inside the reader, and this walk is about where the bytes come from.
    await visitor.getByRole('dialog').getByRole('button', { name: 'Close' }).first().click();
    await expect(visitor.locator('[data-testid="archive-preview"]')).toHaveCount(0);

    // A markdown file, which is read rather than edited.
    await visitor.locator('[title="readme.md"]').first().dblclick();
    await expect(visitor.getByRole('heading', { name: 'Behind the door' })).toBeVisible();
    await visitor.keyboard.press('Escape');
    await expect(visitor.getByRole('heading', { name: 'Behind the door' })).toHaveCount(0);

    // Opened in the editor.
    await visitor.locator('[title="notes.txt"]').first().dblclick();
    await expect(visitor).toHaveURL(new RegExp(`/share/${token}/editor/notes\\.txt$`));
    await expect(visitor.locator('.cm-content')).toContainText('behind the door');
    await visitor.goBack();
    await expect(visitor.locator('[title="notes.txt"]').first()).toBeVisible();

    /**
     * What is known about a file, from the details panel.
     *
     * It asked for the file's mode, owner and group as well — `/api/permissions/…`,
     * an address no visitor may ask and this door turns away. The panel showed the
     * refusal, and under it a mode it had made up: 644, owner read and write,
     * which is the component's own default and not anybody's answer.
     */
    await visitor.locator('[title="notes.txt"]').first().click({ button: 'right' });
    await visitor.getByText('Get Info', { exact: true }).first().click();
    const details = visitor.getByRole('heading', { name: 'notes.txt', level: 2 });
    await expect(details).toBeVisible();
    await expect(visitor.getByText('Sharing & Permissions')).toHaveCount(0);
    // It slides out rather than being taken down, so it is out of the window
    // that is asked for rather than out of the page.
    await visitor.keyboard.press('Escape');
    await expect(details).not.toBeInViewport();

    // And taken away.
    await visitor.locator('[title="notes.txt"]').first().click({ button: 'right' });
    const download = visitor.waitForEvent('download', { timeout: 10000 }).catch(() => null);
    await visitor.getByText('Download', { exact: true }).first().click();
    await download;

    const strayed = [...new Set(refused)].filter((pathname) => !doesWithout.has(pathname));
    expect(strayed, `asked outside the door:\n${strayed.join('\n')}`).toEqual([]);

    // And not one refusal reached the reader. Unless this server cannot read
    // archives at all, which it is right to say out loud — 7-Zip is not on every
    // developer's machine, and that refusal is the server's own, not the door's.
    if (archiveReadable) {
      await expect(visitor.locator('[data-test="notification-count"]')).toHaveCount(0);
    }
  } finally {
    await stranger.close();
  }
});

/**
 * Filing something inside a share, from behind the same door.
 *
 * "Copy to" and the dialogs like it — "Move to", "Extract to", the file picker
 * the editor opens, the Versions panel's "Restore a copy to" — walk folders, and
 * they walked them at `/api/browse/…`: the signed-in application's address, which
 * a door that lets a public link through turns away. The dialog opened on nothing
 * and said the folder could not be listed. The walk goes through the share's own
 * door now, and cannot be sent above the share — whose token is not a folder
 * anybody chose and whose parent is not this visitor's to see.
 */
test('a visitor files a copy inside a share, and the picker never leaves it', async ({
  browser,
}) => {
  test.slow();

  const dir = path.join(volume, 'Workroom');
  fs.mkdirSync(path.join(dir, 'Filed'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'note.txt'), 'to be filed\n');

  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select Workroom' }).click();
  await page.getByRole('button', { name: 'Share selected item' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Read & Write' }).click();
  await dialog.getByRole('button', { name: 'Create Share Link' }).click();
  const link = await dialog.locator('input[readonly]').first().inputValue();
  const token = link.split('/share/')[1];
  await page.keyboard.press('Escape');

  const stranger = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await stranger.newPage();

    /** The same front door as the journey above, and the same one exception. */
    const refused = [];
    await stranger.route('**/*', async (route) => {
      const { pathname } = new URL(route.request().url());
      if (
        pathname.startsWith('/share/') ||
        pathname.startsWith('/api/share/') ||
        pathname.startsWith('/assets/')
      ) {
        return route.continue();
      }
      refused.push(pathname);
      return route.fulfill({
        status: 401,
        contentType: 'text/html',
        body: '<html><body>Authentication required</body></html>',
      });
    });

    await visitor.goto(link);
    await expect(visitor.locator('[title="note.txt"]').first()).toBeVisible();

    /**
     * And the toolbar is there at the top of the share, where everything it
     * offers about a folder had gone missing.
     *
     * A share's address carries its token in a parameter of its own, so the path
     * beside it is empty at the top of the share — which the toolbar read as the
     * list of volumes, a page about no folder at all. Nothing to make something
     * with, nothing to upload with, no sort and no view switcher, until the
     * visitor walked into a subfolder.
     */
    await expect(visitor.getByRole('button', { name: 'New' })).toBeVisible();
    await expect(visitor.getByRole('button', { name: 'Grid view' })).toBeVisible();
    await expect(visitor.getByRole('button', { name: 'Sort options' })).toBeVisible();

    await visitor.locator('[title="note.txt"]').first().click({ button: 'right' });
    await visitor.getByText('Copy to', { exact: true }).first().click();

    const picker = visitor.getByRole('dialog').filter({ hasText: 'Copy to' });
    const crumbs = picker.getByRole('navigation', { name: 'Folder path' });

    // The share's own folders, and not one word about where the share sits.
    await expect(picker.getByText('Filed')).toBeVisible();
    await expect(crumbs).not.toContainText(token);
    await expect(crumbs).not.toContainText('share');

    /**
     * The top of the walk is the share. Sent there — which is what the "Storage"
     * crumb asks for — it stays, rather than asking for the whole instance's
     * listing and being turned away at the door.
     */
    await crumbs.getByRole('button', { name: 'Storage' }).click();
    await expect(picker.getByText('Filed')).toBeVisible();

    await picker.getByText('Filed').click();
    await picker.getByRole('button', { name: 'Copy here' }).click();

    await expect
      .poll(() => fs.existsSync(path.join(dir, 'Filed', 'note.txt')), { timeout: 15000 })
      .toBe(true);
    expect(fs.readFileSync(path.join(dir, 'Filed', 'note.txt'), 'utf8')).toBe('to be filed\n');

    const strayed = [...new Set(refused)].filter((pathname) => pathname !== '/api/auth/status');
    expect(strayed, `asked outside the door:\n${strayed.join('\n')}`).toEqual([]);
  } finally {
    await stranger.close();
  }
});

/**
 * The worst ending this application has: a logo that spins for ever.
 *
 * Everything before the first line of the bundle runs is one `index.html` and
 * one spinning logo. An authentication proxy answers an expired session with a
 * redirect to its own sign-in page, a browser will not run that as a module,
 * and the result is indistinguishable from a page that is merely slow — so the
 * logo turned, and turned, and said nothing.
 *
 * Its own page: the journey's own must not be left with the bundle blocked.
 */
test('a page whose files were turned away says so instead of spinning for ever', async ({
  browser,
}) => {
  // The notice deliberately waits long enough not to accuse a slow connection.
  test.setTimeout(60000);
  const blocked = await browser.newPage();
  try {
    await blocked.route('**/assets/*.js', (route) => route.abort());

    await blocked.goto('/browse/');

    // The logo is all there is, to begin with.
    await expect(blocked.locator('#boot .logo-loader')).toBeVisible();
    await expect(blocked.locator('#boot-trouble')).toHaveText(/turned them away/, {
      timeout: 30000,
    });
    await expect(blocked.getByRole('link', { name: 'Sign in' })).toBeVisible();
  } finally {
    await blocked.close();
  }
});

/**
 * A copy that belongs to the person who asked for it, not to the tab.
 *
 * The work used to run inside the request: closing the tab closed the socket,
 * the socket aborted the transfer, and half a folder was left at the destination
 * with nothing said about it. A transfer of twenty gigabytes is not something to
 * hold a tab open for.
 *
 * Only a browser can hold this. The unit suites prove the register, the route and
 * the panel each on their own, and all three can be right while the tab that goes
 * away still takes the copy with it — the one thing that decides it is whether a
 * real connection closing stops real work. So: a folder of two and a half
 * thousand files, a tab closed an instant after the copy starts, and the disk
 * read afterwards.
 */
test('a copy keeps going after the tab that asked for it has gone', async ({
  browser,
  baseURL,
}) => {
  const heap = path.join(volume, 'Heap');
  const landing = path.join(volume, 'Landing');
  fs.mkdirSync(heap, { recursive: true });
  fs.mkdirSync(landing, { recursive: true });
  // Enough entries that the copy is unmistakably still running a moment after
  // it started, which is when the tab below goes away.
  for (let index = 0; index < 2500; index += 1) {
    fs.writeFileSync(path.join(heap, `item-${String(index).padStart(5, '0')}.txt`), `${index}\n`);
  }
  const arrived = () => {
    try {
      return fs.readdirSync(path.join(landing, 'Heap')).length;
    } catch {
      return 0;
    }
  };

  const context = await browser.newContext({
    storageState: await page.context().storageState(),
    baseURL,
    locale: 'en-US',
  });
  const asked = [];
  context.on('request', (request) => asked.push(request.url()));

  try {
    const starting = await context.newPage();
    await starting.goto('/browse/Projects');
    await starting.getByRole('button', { name: 'Select Heap' }).click();
    await starting.keyboard.press('ControlOrMeta+c');

    await starting.goto('/browse/Projects/Landing');
    // Waited for: a paste is into the folder on screen, and `goto` comes back
    // before the application has settled on which folder that is — pasting into
    // one it does not know yet is pasting into the top level, which is refused.
    await expect(starting.getByRole('heading', { name: 'This folder is empty' })).toBeVisible();
    await starting.keyboard.press('ControlOrMeta+v');

    // The copy has started and is being watched here.
    await expect(starting.getByRole('status').filter({ hasText: 'Copying' })).toBeVisible();
    expect(arrived()).toBeLessThan(2500);

    // And now the reader closes the tab, which says nothing to anybody.
    await starting.close();

    const returning = await context.newPage();
    const from = asked.length;
    await returning.goto('/browse/Projects/Landing');
    // A tab opened later asks what is running for whoever is reading it: that is
    // how the operation comes back on screen rather than being invisible until
    // it is over.
    await expect
      .poll(() => asked.slice(from).some((url) => /\/api\/tasks(\?|$)/.test(url)), {
        timeout: 15000,
      })
      .toBe(true);
    // And away again, so that the copy also *ends* with nobody watching.
    await returning.close();

    // The whole folder arrived, although nothing was left watching it.
    await expect.poll(arrived, { timeout: 60000 }).toBe(2500);
    expect(fs.readFileSync(path.join(landing, 'Heap', 'item-02499.txt'), 'utf8')).toBe('2499\n');

    // And the reader is told, because an end nobody saw is an end nobody was
    // told about. The news waits on the server until somebody is here for it.
    const told = await context.newPage();
    await told.goto('/browse/Projects');
    await expect(told.getByText('An operation finished while nothing was watching')).toBeVisible({
      timeout: 15000,
    });
  } finally {
    await context.close();
  }
});

/**
 * What a file adds up to, read once and not twice.
 *
 * The three things asked of this, end to end: that the figure on screen is the
 * figure of the bytes on disk — taken by the server, under an operation, and
 * checked here against a digest this test computes itself; that opening the
 * panel again shows it without reading the file a second time; and that a file
 * written to since is *not* answered for, which is the whole reason a
 * remembered checksum can be trusted at all.
 */
test('a file says what it adds up to, is not read twice, and is forgotten when it changes', async () => {
  const bytes = 'the same bytes, in both files\n';
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(path.join(volume, 'ledger.txt'), bytes);
  // Two files of a kind nothing can lay out side by side, which is what this
  // comparison is for and what the other one cannot answer.
  fs.writeFileSync(path.join(volume, 'image-a.iso'), Buffer.from([0, 1, 2, 3, 255]));
  fs.writeFileSync(path.join(volume, 'image-b.iso'), Buffer.from([0, 1, 2, 3, 255]));

  // The reading, which is what a POST to this address is; asking what is
  // already known carries the file in the query instead.
  const reads = () => requested.filter((url) => /\/api\/files\/checksums$/.test(url)).length;

  const openInfoOn = async (name) => {
    await page.goto('/browse/Projects');
    await page.getByRole('button', { name: `Select ${name}` }).click({ button: 'right' });
    await page.getByRole('button', { name: 'Get Info' }).click();
    return page.locator('[data-test="info-checksums"]');
  };

  let panel = await openInfoOn('ledger.txt');
  // Nothing is read because a panel was opened: this is minutes of reading on a
  // large file, so it is asked for.
  await expect(panel).toContainText('Not taken yet.');
  expect(reads()).toBe(0);

  await panel.locator('[data-test="info-take-checksums"]').click();
  await expect(panel.locator('[data-test="info-checksum-sha256"]')).toHaveText(sha256, {
    timeout: 20000,
  });
  expect(reads()).toBe(1);

  // Opened again: the same figure, and the file was not read for it.
  panel = await openInfoOn('ledger.txt');
  await expect(panel.locator('[data-test="info-checksum-sha256"]')).toHaveText(sha256);
  expect(reads()).toBe(1);

  // Two disk images, and the one-word answer the menu asks for. Side by side
  // they cannot be compared at all, so this entry has to be offered where that
  // one is not.
  await page.goto('/browse/Projects');
  await page.getByRole('button', { name: 'Select image-a.iso' }).click();
  await page.getByRole('button', { name: 'Select image-b.iso' }).click();
  await page.getByRole('button', { name: 'Select image-b.iso' }).click({ button: 'right' });
  await expect(page.getByRole('button', { name: 'Compare 2 files', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Compare the checksums of 2 files' }).click();
  await expect(page.getByText('The same file, byte for byte')).toBeVisible({ timeout: 20000 });

  // And now the file is written to, which is what makes a remembered figure a
  // lie. The panel goes back to having nothing to show.
  fs.appendFileSync(path.join(volume, 'ledger.txt'), 'and one line more\n');
  panel = await openInfoOn('ledger.txt');
  await expect(panel).toContainText('Not taken yet.');
  await expect(panel.locator('[data-test="info-checksum-sha256"]')).toHaveCount(0);
});

/**
 * An upload that was cut, and the same file handed over again.
 *
 * The one promise of the chunked protocol that nothing else here exercises:
 * what arrived is kept, and the next attempt carries on from it rather than
 * sending the file twice. It is held in a browser because every piece of it
 * lives in a different place — the part on the server's disk, the fingerprint
 * in this browser's storage, and the folder the file was going to, which
 * travels in the endpoint so that one file sent to two folders is two uploads.
 * A unit test can hold each; only this can hold that they agree.
 */
test('an upload that was cut comes back to where it stopped, and is not sent twice', async () => {
  // Forty megabytes, against a chunk size this test does not need to know: big
  // enough that a cut leaves a part behind rather than all or nothing.
  test.setTimeout(240_000);
  const size = 40 * 1024 * 1024;
  const source = path.join(process.env.E2E_ROOT, 'resumable.bin');
  fs.writeFileSync(source, Buffer.alloc(size, 7));
  const landing = path.join(volume, 'Resume');
  fs.mkdirSync(landing, { recursive: true });

  /** Where each attempt at a piece said it was starting from. */
  const offsets = [];
  page.on('request', (request) => {
    if (request.method() !== 'PATCH') return;
    if (!/\/api\/upload\/tus\//.test(request.url())) return;
    offsets.push(Number(request.headers()['upload-offset'] ?? -1));
  });

  const unfinished = async () => {
    const answer = await page.request.get('/api/upload/unfinished');
    return (await answer.json()).items || [];
  };
  const pick = async () => {
    await page.getByRole('button', { name: 'New' }).click();
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Upload File' }).click(),
    ]);
    await chooser.setFiles(source);
  };

  // The first attempt, cut after one piece has landed: everything after it is
  // refused the way a dropped connection refuses it.
  let allowed = 1;
  await page.route('**/api/upload/tus/**', async (route, request) => {
    if (request.method() === 'PATCH') {
      if (allowed <= 0) {
        await route.abort('connectionreset');
        return;
      }
      allowed -= 1;
    }
    await route.continue();
  });

  await page.goto('/browse/Projects/Resume');
  await pick();

  // The server is holding what arrived, and says so when asked — which is how
  // somebody who closed a laptop at six is told at nine instead of finding out.
  // How much arrived is the chunk size's business, not this test's: what matters
  // is that it is some of the file and not all of it.
  await expect
    .poll(
      async () => {
        const [one] = await unfinished();
        return one ? one.offset > 0 && one.offset < size : null;
      },
      { timeout: 90_000 }
    )
    .toBe(true);
  // And now the same file is handed over again, from a page that has been
  // reloaded — the tab that was interrupted is gone, and what tells this one
  // where to carry on from is what the browser kept.
  //
  // The cut stays in place until that tab is gone. It is still retrying, on a
  // timer, and a retry let through before the reload sends more of the file —
  // so where the upload stopped is read once nothing is left to move it.
  await page.reload();
  await page.unroute('**/api/upload/tus/**');
  const [held] = await unfinished();
  const stopped = held.offset;
  expect(stopped).toBeGreaterThan(0);
  expect(stopped).toBeLessThan(size);
  expect(held).toMatchObject({ name: 'resumable.bin', size, uploadTo: 'Projects/Resume' });
  expect(fs.existsSync(path.join(landing, 'resumable.bin'))).toBe(false);
  offsets.length = 0;
  await pick();

  await expect
    .poll(
      () => {
        const file = path.join(landing, 'resumable.bin');
        return fs.existsSync(file) ? fs.statSync(file).size : null;
      },
      { timeout: 120_000 }
    )
    .toBe(size);

  // The proof that it resumed rather than started again: the first piece this
  // attempt sent began where the last one stopped.
  expect(offsets[0]).toBe(stopped);
  // And nothing is left waiting, because the file arrived.
  await expect.poll(unfinished, { timeout: 30_000 }).toEqual([]);
});

test('the page threw nothing along the way', () => {
  expect(thrown, `the page threw:\n${thrown.join('\n')}`).toEqual([]);
});
