// Links the leads on every device through the private LeadGen-data GitHub repo (cloned at data/shared by leads.cmd).
// Each device keeps its own local database and uploads a snapshot of it to its own branch, device/<computer name>,
// as a single replacing commit (force-push), so devices never conflict and the repo does not pile up history.
//   pull: fetch, and merge every other device's snapshot that changed (new leads added, newer copy of a lead wins);
//   push: pull first, then upload this device's full list. Settings (.env) live on main and are committed when edited.
// The GUI does both every 30 s; the merge command pushes when it is done.
// shortcut: merges never delete, so wiping the list means emptying every device's data/leads.db and its branch together.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { config, reloadSettings, SYNC_DIR } from '../config';
import { errMsg, logger } from '../utils/logger';
import { NewerSnapshot, db, mergeLeadsFrom } from './client';

const run = promisify(execFile);
export const DEVICE = (process.env.LEADGEN_DEVICE || os.hostname()).toLowerCase().replace(/[^a-z0-9-]/g, '-');
const OWN_BRANCH = `device/${DEVICE}`;
const local = path.resolve(config.DB_PATH);
const lastSeen = new Map<string, string>(); // device branch -> commit already merged here
let newer = false;
/** True when another device's leads could not be taken in because it runs a newer version: this one needs a restart to update. */
export const newerElsewhere = () => newer;

/** git in the data repo; reflogs off so replaced snapshots become unreachable and can be pruned. */
async function git(args: string[], input?: string): Promise<string> {
  const p = run('git', ['-C', SYNC_DIR, '-c', 'core.logAllRefUpdates=false', '-c', 'user.name=Lead Engine', '-c', 'user.email=lead-engine@localhost', ...args], { maxBuffer: 1 << 30, windowsHide: true });
  if (input !== undefined) p.child.stdin?.end(input);
  return (await p).stdout.trim();
}

const isRepo = () => fs.existsSync(path.join(SYNC_DIR, '.git'));

/** Merges every other device's snapshot that changed since this device last merged it. */
export async function pullLeads(): Promise<void> {
  if (!isRepo()) return;
  try {
    await git(['fetch', '-q', '--prune', 'origin']);
    // Settings another device saved: fast-forward main when this device has no unsaved edit of its own, then apply them.
    if (!(await git(['status', '--porcelain', '--', '.env'])) && (await git(['rev-parse', 'HEAD'])) !== (await git(['rev-parse', 'origin/main']).catch(() => ''))) {
      await git(['merge', '-q', '--ff-only', 'origin/main']).then(() => reloadSettings() && logger.info('settings changed on another device were applied'), () => undefined);
    }
    const refs = await git(['for-each-ref', '--format=%(objectname) %(refname:lstrip=3)', 'refs/remotes/origin/device/']);
    for (const line of refs.split('\n').filter(Boolean)) {
      const [sha = '', name = ''] = line.split(' ');
      const branch = `device/${name}`;
      if (branch === OWN_BRANCH || lastSeen.get(branch) === sha) continue;
      const copy = `${local}.pull`;
      try {
        const { stdout } = await run('git', ['-C', SYNC_DIR, 'cat-file', 'blob', `${sha}:leads.db`], { encoding: 'buffer', maxBuffer: 1 << 30, windowsHide: true });
        fs.writeFileSync(copy, stdout);
        const r = mergeLeadsFrom(copy);
        lastSeen.set(branch, sha);
        if (r.added || r.updated) logger.info({ from: name, ...r }, 'leads from another device merged');
      } catch (err) {
        if (!(err instanceof NewerSnapshot)) throw err;
        newer = true; // the other devices' snapshots are still merged; this one waits for the update
        logger.warn({ from: name }, 'another device runs a newer Lead Engine; restart this one to update');
      } finally {
        fs.rmSync(copy, { force: true });
      }
    }
  } catch (err) {
    logger.warn({ err: errMsg(err) }, 'could not get leads from GitHub; trying again shortly');
  }
}

/** Pulls first so other devices' work is kept, then uploads this device's full list (and edited settings). False when the upload failed and must be retried. */
export async function pushLeads(): Promise<boolean> {
  if (!isRepo()) return true;
  await pullLeads();
  const tmp = `${local}.push`;
  try {
    await db.backup(tmp);
    const blob = await git(['hash-object', '-w', tmp]);
    const tree = await git(['mktree'], `100644 blob ${blob}\tleads.db\n`);
    const commit = await git(['commit-tree', tree, '-m', `leads from ${DEVICE}`]);
    await git(['push', '-q', '-f', 'origin', `${commit}:refs/heads/${OWN_BRANCH}`]);
    if (await git(['status', '--porcelain', '--', '.env'])) {
      await git(['commit', '-q', '-m', `settings from ${DEVICE}`, '--', '.env']);
      await git(['pull', '-q', '--rebase']);
      await git(['push', '-q', 'origin', 'HEAD:main']);
    }
    await git(['prune', '--expire=now']); // drop this device's replaced snapshots and others' old ones
    logger.debug('leads shared to GitHub');
    return true;
  } catch (err) {
    logger.warn({ err: errMsg(err) }, 'could not share leads to GitHub; trying again shortly');
    return false;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

let lastVersion: number | null = null;
/** One sync round for the GUI: pull, and push when the local database changed (the CLI runs as child processes). */
export async function syncLeads(): Promise<void> {
  const version = Number(db.pragma('data_version', { simple: true })); // changes when another connection commits
  if (version === lastVersion) return pullLeads();
  if (await pushLeads()) lastVersion = version; // a failed upload is retried on the next round, not forgotten
}
