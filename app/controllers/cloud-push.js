import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import axios from 'axios';
import FormData from 'form-data';
import config from '../../config/config.js';
import * as rest from '../others/restware.js';
import { Asset } from '../models/assets.js';
import { Group } from '../models/group.js';
import { Label } from '../models/label.js';
import { Player } from '../models/player.js';
import { runShell, emitToPlayer } from './players.js';

/**
 * Push this server's content into a piSignage cloud or self-hosted account.
 *
 * Everything goes through that server's ordinary REST API, so it needs nothing
 * installed on the other side:
 *
 *   labels     POST /api/labels
 *   media      POST /api/files?postupload=1   (one file per request)
 *   links      POST /api/links
 *   playlists  POST /api/playlists            (POST /api/playlists/:name to replace)
 *   groups     POST /api/groups               (POST /api/groups/:id to replace)
 *
 * Copying content moves no players and deploys nothing. Players are moved in a
 * separate, explicit step (see "players" below): each one is checked for
 * reaching the cloud server, registered there with a managed license, its
 * group is deployed, and only then is the player told to change server.
 *
 * Sign-in returns a token that is kept in memory for the push. The password is
 * used for that one request and never stored.
 *
 * Items that already exist in the account are left alone unless the push is
 * started with `overwrite`, so a push that failed part-way can simply be run
 * again and carries on where it stopped.
 */

const REQUEST_TIMEOUT = 60 * 1000;
const MAX_RESULTS = 2000;

// Link assets are small JSON files; they go through the links API, not upload.
const linkRegexes = [
    config.linkUrlRegex, config.CORSLink, config.liveStreamRegex, config.omxStreamRegex,
    config.mediaRss, config.localFolderRegex, config.radioFileRegex
];
const isLinkFile = (name) => linkRegexes.some((re) => re.test(name));
const isPlaylistFile = (name) => name.startsWith('__') && name.endsWith('.json');
const tempUploadRegex = /^[0-9a-f]{32}$/;       // multer temp file, see upload-storage.js

// Asset fields of a playlist row that hold a file name (one per zone).
const playlistZoneFields = ['filename', 'side', 'bottom', 'zone4', 'zone5', 'zone6'];

// Group fields that only make sense on the server that wrote them.
const groupLocalFields = [
    '_id', '__v', 'createdAt', 'createdBy', 'installation',
    'deployedPlaylists', 'deployedAssets', 'deployedTicker', 'lastDeployed'
];

let session = null;     // { server, playerServer, token, username }
let plan = null;        // last comparison of local content with the account
let job = null;         // the running or last finished push
let abortController = null;

class CloudError extends Error {
    constructor(message, extra = {}) {
        super(message);
        Object.assign(this, extra);
    }
}

// The cloud server strips these characters and transliterates a few letters
// when it stores a name. Mirroring that lets us recognise a file that is
// already there under its stored name.
const cloudName = (name) => {
    const tr = { 'ä': 'ae', 'ö': 'oe', 'ß': 'ss', 'ü': 'ue', 'æ': 'ae', 'ø': 'oe', 'å': 'aa', 'é': 'e', 'è': 'e' };
    return name.normalize('NFC')
        .replace(config.filenameRegex, '')
        .replace(/[äößüæøåéè]/gi, (m) => tr[m] || tr[m.toLowerCase()] || m);
};

const normalizeServer = (input) => {
    let value = String(input || '').trim();
    if (!value) throw new CloudError('Server address is missing');
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    let url;
    try {
        url = new URL(value);
    } catch {
        throw new CloudError('Server address is not a valid URL');
    }
    return url.origin;
};

const describeNetworkError = (err, server) => {
    if (axios.isCancel(err)) return new CloudError('Cancelled', { cancelled: true });
    if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
        return new CloudError(`No answer from ${server} (timed out)`);
    }
    return new CloudError(`Could not reach ${server}: ${err.code || err.message}`);
};

// One authenticated call to the cloud server; resolves with the `data` of its
// { success, stat_message, data } envelope.
const cloud = async (method, url, data, options = {}) => {
    if (!session) throw new CloudError('Not connected', { auth: true });

    const send = (server) => axios({
        method,
        url: server + url,
        data,
        headers: { 'x-access-token': session.token, ...options.headers },
        timeout: options.timeout ?? REQUEST_TIMEOUT,
        maxRedirects: 0,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        signal: abortController?.signal,
        validateStatus: () => true
    }).catch((err) => { throw describeNetworkError(err, server); });

    let res = await send(session.server);

    // The server may send an account to its own sub-domain. Follow that once
    // for requests that can be replayed (an upload stream cannot).
    if ([301, 302, 307, 308].includes(res.status) && res.headers.location && !options.noRetry) {
        session.server = new URL(res.headers.location, session.server).origin;
        res = await send(session.server);
    }

    if (res.status === 401) {
        throw new CloudError('The cloud sign-in has expired. Connect again to continue.', { auth: true });
    }
    if (res.status === 413) throw new CloudError('File is too large for the cloud server');
    if (res.status < 200 || res.status >= 300) {
        throw new CloudError(`Cloud server answered ${res.status}`);
    }
    const body = res.data;
    if (!body || typeof body !== 'object') throw new CloudError('Unexpected answer from the cloud server');
    if (body.success === false) {
        throw new CloudError(String(body.stat_message || 'Request refused').replace(/[:\s]+$/, ''), { body });
    }
    return body.data;
};

// Sign in for a token. Resolves { token, username } or { otp: message }.
const signIn = async (server, email, password, code) => {
    const attempt = (target) => axios.post(
        `${target}/api/session`,
        { email, password, getToken: true, ...(code ? { code } : {}) },
        { timeout: REQUEST_TIMEOUT, maxRedirects: 0, validateStatus: () => true }
    ).catch((err) => { throw describeNetworkError(err, target); });

    let res = await attempt(server);

    // Accounts can live on another server of the same service.
    if (res.status === 401 && res.data?.redirect && res.data.domain) {
        server = normalizeServer(res.data.domain);
        res = await attempt(server);
    }

    if (res.status === 200 && res.data?.token) {
        return { server, token: res.data.token, username: res.data.userInfo?.username || email };
    }
    if (res.status === 401 && res.data && typeof res.data === 'object') {
        const message = res.data.message || 'Sign-in refused';
        if (res.data.provider || /otp/i.test(message)) {
            // A wrong code comes back as a plain refusal; only a missing one asks.
            if (!code) return { server, otp: 'Enter the one-time code for this account. It is emailed, or shown in your authenticator app.' };
        }
        throw new CloudError(message);
    }
    if (res.status === 200) {
        throw new CloudError('That server did not return a sign-in token. Check the server address.');
    }
    throw new CloudError(`Sign-in failed: the server answered ${res.status}. Check the server address.`);
};

// ---- local content ----------------------------------------------------------

const readLocal = async () => {
    const entries = await fsp.readdir(config.mediaDir, { withFileTypes: true });
    const assets = await Asset.find().lean();
    const assetByName = new Map(assets.map((a) => [a.name, a]));

    const files = [];
    const links = [];
    const playlists = [];

    for (const entry of entries) {
        const name = entry.name;
        if (!entry.isFile() || name.startsWith('.') || tempUploadRegex.test(name)) continue;
        if (config.systemAssets.includes(name)) continue;

        const filePath = path.join(config.mediaDir, name);
        if (isPlaylistFile(name)) {
            const plName = name.slice(2, -'.json'.length);
            if (plName !== 'TV_OFF') playlists.push({ name: plName, path: filePath });
        } else {
            const asset = assetByName.get(name) || {};
            const item = {
                name,
                path: filePath,
                labels: (asset.labels || []).filter((l) => typeof l === 'string'),
                validity: asset.validity || {}
            };
            if (isLinkFile(name)) {
                links.push(item);
            } else {
                item.size = (await fsp.stat(filePath)).size;
                files.push(item);
            }
        }
    }

    const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true });
    const groups = await Group.find({ name: { $not: /__player__/ } }).lean();
    const labels = await Label.find().lean();

    return {
        files: files.sort(byName),
        links: links.sort(byName),
        playlists: playlists.sort(byName),
        groups: groups.sort(byName),
        labels: labels.sort(byName)
    };
};

// ---- comparison with the account --------------------------------------------

const readRemote = async () => {
    const filesData = await cloud('get', '/api/files');
    const playlists = await cloud('get', '/api/playlists');
    const groups = await cloud('get', '/api/groups');
    const labels = await cloud('get', '/api/labels');

    return {
        files: new Set((filesData?.files || []).map(String)),
        // { total, used } in MB
        storage: filesData?.sizes || null,
        playlists: new Set((playlists || []).map((p) => p.name)),
        groups: new Map((groups || []).map((g) => [g.name, g._id])),
        labels: new Set((labels || []).map((l) => l.name))
    };
};

const buildPlan = async () => {
    const local = await readLocal();
    const remote = await readRemote();

    // `remoteName` is the name the item already has in the account, if any.
    const mark = (items, names) => items.map((item) => {
        const remoteName = [item.name, cloudName(item.name)].find((n) => names.has(n)) || null;
        return { ...item, remoteName, exists: remoteName !== null };
    });
    const items = {
        labels: mark(local.labels, remote.labels),
        files: mark(local.files, remote.files),
        links: mark(local.links, remote.files),
        playlists: mark(local.playlists, remote.playlists),
        groups: mark(local.groups, remote.groups)
    };

    const count = (list) => ({ total: list.length, existing: list.filter((i) => i.exists).length });
    const newBytes = items.files.filter((f) => !f.exists).reduce((sum, f) => sum + f.size, 0);
    const allBytes = items.files.reduce((sum, f) => sum + f.size, 0);

    const MB = 1024 * 1024;
    const storage = remote.storage && Number.isFinite(remote.storage.total)
        ? { totalBytes: remote.storage.total * MB, usedBytes: (remote.storage.used || 0) * MB }
        : null;
    const freeBytes = storage ? Math.max(0, storage.totalBytes - storage.usedBytes) : null;

    return {
        items,
        remote,
        summary: {
            counts: {
                labels: count(items.labels),
                files: count(items.files),
                links: count(items.links),
                playlists: count(items.playlists),
                groups: count(items.groups)
            },
            newBytes,
            allBytes,
            storage,
            // Replacing a file frees its old copy, so only new files are counted
            // against the free space.
            fits: freeBytes === null ? true : newBytes <= freeBytes
        }
    };
};

// ---- the push ---------------------------------------------------------------

const record = (type, name, status, note) => {
    job.steps[type][status] += 1;
    if (status === 'failed') job.failed += 1;
    if (job.results.length < MAX_RESULTS) job.results.push({ type, name, status, note });
};

// Stop the whole push for errors that will hit every later item too.
const isFatal = (err) => err.auth || err.cancelled || /storage limit/i.test(err.message);

// `replaceable: false` is for items with nothing to replace (a label is only a name).
const runStep = async (type, items, pushOne, { replaceable = true } = {}) => {
    job.phase = type;
    for (const item of items) {
        if (job.cancelRequested) throw new CloudError('Cancelled', { cancelled: true });
        job.current = item.name;
        if (item.exists && !(job.overwrite && replaceable)) {
            record(type, item.name, 'skipped', 'Already in the account');
            if (item.size) job.bytesDone += item.size;
            continue;
        }
        const before = job.bytesDone;
        try {
            const note = await pushOne(item);
            record(type, item.name, 'done', note);
        } catch (err) {
            if (isFatal(err)) throw err;
            record(type, item.name, 'failed', err.message);
        }
        // Progress counts whole files whether or not the upload went through.
        if (item.size) job.bytesDone = before + item.size;
    }
};

const pushLabel = async (label) => {
    await cloud('post', '/api/labels', { name: label.name });
};

const pushFile = async (file, fileNames) => {
    const form = new FormData();
    form.append('categories', JSON.stringify(file.labels));
    form.append('validity', JSON.stringify(file.validity));

    const before = job.bytesDone;
    const stream = fs.createReadStream(file.path);
    stream.on('data', (chunk) => { job.bytesDone += chunk.length; });
    form.append('assets', stream, { filename: file.name, knownLength: file.size });

    let stored;
    try {
        stored = await cloud('post', '/api/files?postupload=1', form, {
            headers: form.getHeaders(),
            timeout: 0,          // large files: no overall deadline
            noRetry: true
        });
    } finally {
        stream.destroy();
        job.bytesDone = before;
    }

    const storedName = Array.isArray(stored) && stored[0]?.name;
    if (!storedName) throw new CloudError('The cloud server did not store the file');
    if (storedName !== file.name) {
        fileNames.set(file.name, storedName);
        return `Stored as ${storedName}`;
    }
};

const pushLink = async (link) => {
    let details;
    try {
        details = JSON.parse(await fsp.readFile(link.path, 'utf8'));
    } catch {
        throw new CloudError('Link file could not be read');
    }
    if (!details?.name || !details?.type) throw new CloudError('Link file has no name or type');
    // Updating an existing link uses the same call with its file name.
    const url = link.exists ? `/api/links/${encodeURIComponent(link.name)}` : '/api/links';
    await cloud('post', url, { details, categories: link.labels });
};

const renameIn = (value, names) => (typeof value === 'string' && names.has(value) ? names.get(value) : value);

const pushPlaylist = async (playlist, fileNames, playlistNames) => {
    let data;
    try {
        data = JSON.parse(await fsp.readFile(playlist.path, 'utf8'));
    } catch {
        throw new CloudError('Playlist file could not be read');
    }

    const assets = (data.assets || []).map((row) => {
        const copy = { ...row };
        for (const field of playlistZoneFields) copy[field] = renameIn(copy[field], fileNames);
        return copy;
    });

    const body = {
        settings: data.settings || {},
        assets,
        schedule: data.schedule || {},
        layout: data.layout || '1',
        templateName: renameIn(data.templateName || 'custom_layout.html', fileNames),
        videoWindow: data.videoWindow ?? null,
        zoneVideoWindow: data.zoneVideoWindow || {}
    };
    if (Array.isArray(data.labels)) body.labels = data.labels;

    let storedName = playlist.name;
    if (playlist.exists) {
        storedName = playlist.remoteName;
        await cloud('post', `/api/playlists/${encodeURIComponent(storedName)}`, body);
    } else {
        storedName = await cloud('post', '/api/playlists', { file: playlist.name, playlist: body }) || playlist.name;
    }
    if (storedName !== playlist.name) playlistNames.set(playlist.name, storedName);

    // Lets the account show which playlists each asset is used in. Cosmetic,
    // so a failure here does not fail the playlist.
    const used = [...new Set(assets.flatMap((row) => playlistZoneFields.map((f) => row[f])))]
        .filter((name) => typeof name === 'string' && name);
    await cloud('post', '/api/playlistfiles', { playlist: storedName, assets: used }).catch(() => {});

    if (storedName !== playlist.name) return `Stored as ${storedName}`;
};

// A local group as the cloud API takes it, with stored names substituted.
const groupBody = (group, fileNames = new Map(), playlistNames = new Map()) => {
    const body = { ...group };
    for (const field of groupLocalFields) delete body[field];
    delete body.exists;         // our own comparison markers
    delete body.remoteName;

    body.playlists = (group.playlists || []).map((pl) => (
        pl && typeof pl === 'object' ? { ...pl, name: renameIn(pl.name, playlistNames) } : pl
    ));
    body.assets = (group.assets || []).map((name) => {
        // Playlist files are listed here too, as __<name>.json
        if (typeof name === 'string' && isPlaylistFile(name)) {
            const plName = name.slice(2, -'.json'.length);
            return playlistNames.has(plName) ? `__${playlistNames.get(plName)}.json` : name;
        }
        return renameIn(name, fileNames);
    });
    body.playlistToSchedule = renameIn(body.playlistToSchedule, playlistNames);
    body.logo = renameIn(body.logo, fileNames);
    return body;
};

const pushGroup = async (group, fileNames, playlistNames, remoteGroups) => {
    const body = groupBody(group, fileNames, playlistNames);

    if (group.exists) {
        await cloud('post', `/api/groups/${remoteGroups.get(group.remoteName)}`, body);
    } else {
        await cloud('post', '/api/groups', body);
    }
};

const runJob = async () => {
    const { items, remote } = plan;
    const fileNames = new Map();        // local file name -> name stored in the cloud
    const playlistNames = new Map();    // same for playlists

    // Items already in the account under a slightly different stored name.
    for (const item of [...items.files, ...items.links]) {
        if (item.exists && item.remoteName !== item.name) fileNames.set(item.name, item.remoteName);
    }
    for (const item of items.playlists) {
        if (item.exists && item.remoteName !== item.name) playlistNames.set(item.name, item.remoteName);
    }

    try {
        await runStep('labels', items.labels, pushLabel, { replaceable: false });
        await runStep('files', items.files, (file) => pushFile(file, fileNames));
        await runStep('links', items.links, pushLink);
        await runStep('playlists', items.playlists, (pl) => pushPlaylist(pl, fileNames, playlistNames));
        await runStep('groups', items.groups, (g) => pushGroup(g, fileNames, playlistNames, remote.groups));
        job.state = job.failed ? 'finished-with-errors' : 'finished';
    } catch (err) {
        if (err.cancelled) {
            job.state = 'cancelled';
        } else {
            job.state = 'failed';
            job.error = err.message;
            if (err.auth) session = null;
        }
    } finally {
        job.phase = null;
        job.current = null;
        job.finishedAt = new Date().toISOString();
        abortController = null;
        plan = null;    // the account has changed; compare again before another push
    }
};

const isRunning = () => job?.state === 'running';

const publicStatus = () => ({
    connected: !!session,
    server: session?.server || null,
    username: session?.username || null,
    summary: plan?.summary || null,
    job
});

const sendFailure = (res, message, err) => {
    // sendError appends err.toString(), which would repeat the "Error:" prefix.
    return rest.sendError(res, err?.message ? `${message}: ${err.message}` : message);
};

// ---- routes -----------------------------------------------------------------

// Connection, comparison and push progress (GET /api/cloudpush)
export const getStatus = (req, res) => rest.sendSuccess(res, 'Cloud push status', publicStatus());

// Sign in to the account and compare content (POST /api/cloudpush/connect)
export const connect = async (req, res) => {
    if (isRunning()) return rest.sendError(res, 'A push is already running');

    const { email, password, code } = req.body || {};
    if (!email || !password) return rest.sendError(res, 'Email and password are required');

    try {
        const server = normalizeServer(req.body.server);
        const result = await signIn(server, String(email).trim(), String(password), code && String(code).trim());
        if (result.otp) {
            return rest.sendSuccess(res, 'One-time code needed', { otpRequired: true, message: result.otp });
        }
        // `server` may later move to the account's own sub-domain for API calls;
        // players are always pointed at the server that accepted the sign-in.
        session = { server: result.server, playerServer: result.server, token: result.token, username: result.username };
        playerState.clear();
        job = null;     // a report from an earlier connection would only confuse
        plan = await buildPlan();
        return rest.sendSuccess(res, 'Connected', publicStatus());
    } catch (err) {
        session = null;
        plan = null;
        return sendFailure(res, 'Could not connect', err);
    }
};

// Compare again, e.g. after freeing space in the account (POST /api/cloudpush/refresh)
export const refresh = async (req, res) => {
    if (isRunning()) return rest.sendError(res, 'A push is already running');
    if (!session) return rest.sendError(res, 'Not connected');
    try {
        plan = await buildPlan();
        return rest.sendSuccess(res, 'Compared', publicStatus());
    } catch (err) {
        if (err.auth) session = null;
        return sendFailure(res, 'Could not read the account', err);
    }
};

// Start pushing (POST /api/cloudpush/start)
export const start = async (req, res) => {
    if (isRunning()) return rest.sendError(res, 'A push is already running');
    if (!session) return rest.sendError(res, 'Not connected');

    try {
        // Always compare right before pushing, so "already there" is current.
        plan = await buildPlan();
    } catch (err) {
        if (err.auth) session = null;
        return sendFailure(res, 'Could not read the account', err);
    }

    const overwrite = req.body?.overwrite === true;
    const { summary } = plan;
    if (!summary.fits) {
        return rest.sendError(res, 'Not enough storage in the account for the new files');
    }

    const step = () => ({ total: 0, done: 0, skipped: 0, failed: 0 });
    job = {
        state: 'running',
        overwrite,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        phase: null,
        current: null,
        bytesTotal: summary.allBytes,
        bytesDone: 0,
        failed: 0,
        error: null,
        steps: { labels: step(), files: step(), links: step(), playlists: step(), groups: step() },
        results: []
    };
    for (const type of Object.keys(job.steps)) job.steps[type].total = plan.items[type].length;

    abortController = new AbortController();
    runJob();   // not awaited: progress is read with GET /api/cloudpush

    return rest.sendSuccess(res, 'Push started', publicStatus());
};

// Stop the running push; finished items stay in the account (POST /api/cloudpush/cancel)
export const cancel = (req, res) => {
    if (isRunning()) {
        job.cancelRequested = true;
        abortController?.abort();
    }
    return rest.sendSuccess(res, 'Cancel requested', publicStatus());
};

// ---- players ----------------------------------------------------------------

// Per player (by cpuSerialNumber), for this connection only:
//   verify: { status: 'ok' | 'failed' | 'unsupported', detail }
//   move:   { status: 'switched' | 'failed', detail }
const playerState = new Map();

const REACH_OK = 'PISIGNAGE_REACH_OK';
const REACH_FAIL = 'PISIGNAGE_REACH_FAIL';
const VERIFY_TIMEOUT = 30 * 1000;

// Android / PWA players have no shell; they take a `changeserver` message.
const isAndroid = (player) => String(player.cpuSerialNumber || '').startsWith('5000');
const isSelfGroup = (name) => typeof name === 'string' && name.startsWith('__player__');

// The address goes into a shell command on the player, so accept only a plain origin.
const playerServer = () => {
    const server = session?.playerServer || '';
    if (!/^https?:\/\/[A-Za-z0-9.\-:[\]]+$/.test(server)) throw new CloudError('Server address cannot be sent to players');
    return server;
};

// Fetch the cloud server from the player itself: proves DNS, outbound HTTPS
// and a sane clock (TLS fails on a wrong one). Changes nothing on the player.
const verifyCommand = (server) => (
    `wget -q -T 10 -t 1 -O /dev/null '${server}/' && echo ${REACH_OK} || echo ${REACH_FAIL}:$?`
);

// Same command the cloud server uses to move a player between its own domains.
const switchCommand = (player, server) => {
    const packageJson = player.webSocket ? '/home/pi/player2/package.json' : '/home/pi/piSignagePro/package.json';
    return `sed -i -e 's|.*"config_server".*|    "config_server": "${server}",|g' ` +
        `-e 's|.*"media_server".*|    "media_server":   "${server}",|g' ${packageJson};sleep 1;sudo reboot`;
};

const wgetFailure = (code) => ({
    4: 'network failure (no route or DNS)',
    5: 'TLS failure (check the date and time on the player)',
    8: 'the server answered with an error'
}[code] || `wget exit code ${code}`);

const verifyPlayer = async (player) => {
    if (!player.isConnected) return { status: 'failed', detail: 'Player is offline' };
    if (isAndroid(player)) return { status: 'unsupported', detail: 'This player type cannot be checked' };

    const reply = await runShell(player, verifyCommand(playerServer()), VERIFY_TIMEOUT);
    const out = `${reply.stdout || ''}`;
    if (out.includes(REACH_OK)) return { status: 'ok', detail: 'Reached the cloud server' };
    const failed = out.match(new RegExp(`${REACH_FAIL}:(\\d+)`));
    if (failed) return { status: 'failed', detail: `Could not reach the cloud server: ${wgetFailure(Number(failed[1]))}` };
    return { status: 'failed', detail: reply.err ? String(reply.err) : 'Unexpected answer from the player' };
};

const readRemotePlayers = async () => {
    const data = await cloud('get', '/api/players');
    const groups = await cloud('get', '/api/groups?all=1');
    return {
        players: new Map((data?.objects || []).map((p) => [p.cpuSerialNumber, p])),
        groups: new Map((groups || []).map((g) => [g.name, g]))
    };
};

const describePlayers = (locals, remote) => locals.map((player) => {
    const cpu = player.cpuSerialNumber;
    const inCloud = remote.players.get(cpu);
    const groupName = player.group?.name || 'default';
    const state = playerState.get(cpu) || {};
    return {
        id: String(player._id),
        name: player.name || cpu,
        cpuSerialNumber: cpu,
        group: isSelfGroup(groupName) ? null : groupName,
        // A player with its own (not shared) group gets one created on registration.
        groupInAccount: isSelfGroup(groupName) || remote.groups.has(groupName),
        connected: !!player.isConnected,
        android: isAndroid(player),
        verify: state.verify || null,
        move: state.move || null,
        cloud: inCloud ? { connected: !!inCloud.isConnected, group: inCloud.group?.name || null } : null
    };
});

const listPlayers = async () => {
    const locals = await Player.find().sort({ name: 1 }).lean();
    return describePlayers(locals, await readRemotePlayers());
};

const requireSession = (res) => {
    if (session) return true;
    rest.sendError(res, 'Not connected');
    return false;
};

const playerFailure = (res, message, err) => {
    if (err?.auth) session = null;
    return sendFailure(res, message, err);
};

// Local players and where each stands in the account (GET /api/cloudpush/players)
export const getPlayers = async (req, res) => {
    if (!requireSession(res)) return;
    try {
        return rest.sendSuccess(res, 'Players', await listPlayers());
    } catch (err) {
        return playerFailure(res, 'Could not read the players', err);
    }
};

// Check from each player that it reaches the cloud server
// (POST /api/cloudpush/players/verify { ids })
export const verifyPlayers = async (req, res) => {
    if (!requireSession(res)) return;
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    try {
        const players = await Player.find({ _id: { $in: ids } }).lean();
        await Promise.all(players.map(async (player) => {
            const state = playerState.get(player.cpuSerialNumber) || {};
            state.verify = await verifyPlayer(player);
            playerState.set(player.cpuSerialNumber, state);
        }));
        return rest.sendSuccess(res, 'Verified', await listPlayers());
    } catch (err) {
        return playerFailure(res, 'Could not verify the players', err);
    }
};

// Register one player in the account with a managed license. Resolves with the
// account's group for it. An existing player-only license of the same account
// is regenerated as managed by the cloud server.
const registerPlayer = async (player, remote) => {
    const cpu = player.cpuSerialNumber;
    const groupName = player.group?.name || 'default';
    const existing = remote.players.get(cpu);
    if (existing) return { group: existing.group, registered: false };

    const body = {
        cpuSerialNumber: cpu,
        name: player.name || cpu,
        managed: true,
        TZ: player.TZ,
        labels: (player.labels || []).filter((l) => typeof l === 'string')
    };
    if (player.note) body.note = player.note;
    if (player.configLocation) body.configLocation = player.configLocation;

    let selfGroup = null;
    if (isSelfGroup(groupName)) {
        // No group sent: the cloud server creates the player's own group.
        selfGroup = await Group.findOne({ name: groupName }).lean();
    } else {
        const group = remote.groups.get(groupName);
        if (!group) throw new CloudError(`Group ${groupName} is not in the account. Copy content first.`);
        body.group = { _id: group._id, name: group.name };
    }

    const saved = await cloud('post', '/api/players', body);
    if (!saved?.group?._id) throw new CloudError('The cloud server did not return the registered player');

    // Give the new own-group the playlists and settings it has here.
    if (selfGroup) {
        const settings = groupBody(selfGroup);
        delete settings.name;
        await cloud('post', `/api/groups/${saved.group._id}`, settings);
    }
    return { group: saved.group, registered: true };
};

// Tell the player to use the cloud server. It reboots, so no answer is normal.
const switchPlayer = async (player) => {
    const server = playerServer();
    if (isAndroid(player)) {
        emitToPlayer(player, 'changeserver', server);
        return;
    }
    const reply = await runShell(player, switchCommand(player, server), 8000);
    if (reply.err && !reply.timeout) throw new CloudError(String(reply.err));
};

// Register, deploy and switch players (POST /api/cloudpush/players/move)
//   { ids, deploy: true, unverified: [ids of players allowed without a check] }
// `deploy: true` is required: a player that arrives in the account before its
// group is deployed there has nothing to play.
export const movePlayers = async (req, res) => {
    if (!requireSession(res)) return;
    if (isRunning()) return rest.sendError(res, 'A content copy is running. Wait for it to finish.');

    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
    const unverified = new Set(Array.isArray(req.body?.unverified) ? req.body.unverified.map(String) : []);
    if (req.body?.deploy !== true) {
        return rest.sendError(res, 'Deploying the group in the account must be confirmed');
    }

    try {
        const players = await Player.find({ _id: { $in: ids } }).lean();
        const remote = await readRemotePlayers();
        const deployed = new Set();     // cloud group ids deployed by this request

        for (const player of players) {
            const cpu = player.cpuSerialNumber;
            const state = playerState.get(cpu) || {};
            playerState.set(cpu, state);
            const fail = (detail) => { state.move = { status: 'failed', detail }; };

            // Already moved and connected there: nothing to do, keep its status.
            if (remote.players.get(cpu)?.isConnected) continue;
            if (!player.isConnected) { fail('Player is offline'); continue; }
            const verified = state.verify?.status === 'ok' ||
                (state.verify?.status === 'unsupported' && unverified.has(String(player._id)));
            if (!verified) { fail('Verify that the player reaches the cloud server first'); continue; }

            let step = 'register';
            try {
                const { group } = await registerPlayer(player, remote);
                step = 'deploy';
                if (!deployed.has(String(group._id))) {
                    await cloud('post', `/api/groups/${group._id}`, { deploy: true });
                    deployed.add(String(group._id));
                }
                step = 'switch';
                await switchPlayer(player);
                state.move = { status: 'switched', detail: 'Told to change server. It restarts and should connect to the account shortly.' };
            } catch (err) {
                if (err.auth) throw err;
                const where = {
                    register: 'Could not register in the account',
                    deploy: 'Registered, but the group could not be deployed, so the player was not switched',
                    switch: 'Registered and deployed, but the player did not take the change'
                }[step];
                fail(`${where}: ${err.message}`);
            }
        }
        return rest.sendSuccess(res, 'Done', await listPlayers());
    } catch (err) {
        return playerFailure(res, 'Could not move the players', err);
    }
};

// Forget the sign-in (DELETE /api/cloudpush)
export const disconnect = (req, res) => {
    if (isRunning()) return rest.sendError(res, 'A push is running. Cancel it first.');
    session = null;
    plan = null;
    job = null;
    playerState.clear();
    return rest.sendSuccess(res, 'Disconnected', publicStatus());
};
