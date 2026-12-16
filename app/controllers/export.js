import fs from 'fs/promises';
import path from 'path';
import archiver from 'archiver';
import config from '../../config/config.js';
import * as rest from '../others/restware.js';
import { Asset } from '../models/assets.js';
import { Group } from '../models/group.js';
import { Label } from '../models/label.js';
import { Player } from '../models/player.js';
import { getSettingsModel } from './licenses.js';

/**
 * Zip export of this installation: media files (playlists are the
 * `__<name>.json` files among them), thumbnails, license files and the
 * database collections as JSON.
 *
 * The zip is streamed to the browser, never built on disk, and is refused
 * above `config.exportMaxBytes` so a large library cannot tie the server up
 * for a long download. Larger installs use the manual backup in MIGRATION.md.
 *
 * Layout of the archive:
 *   manifest.json
 *   db/{assets,groups,labels,players,settings}.json
 *   media/<file>            media/_thumbnails/<file>
 *   licenses/<installation>/<file>
 */

const EXPORT_FORMAT = 1;

// Multer temp name of an upload still in progress (see upload-storage.js).
const tempUploadRegex = /^[0-9a-f]{32}$/;

// Regular files directly inside `dir`, with sizes. Missing folder → none.
const listFiles = async (dir, zipDir) => {
    let entries;
    try {
        entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }

    const files = [];
    for (const entry of entries) {
        if (!entry.isFile()) continue;                 // skips folders and symlinks
        if (entry.name.startsWith('.')) continue;      // .DS_Store and friends
        if (tempUploadRegex.test(entry.name)) continue;

        const filePath = path.join(dir, entry.name);
        try {
            const stat = await fs.stat(filePath);
            files.push({ path: filePath, name: `${zipDir}/${entry.name}`, size: stat.size });
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;      // deleted while scanning
        }
    }
    return files;
};

// Sub-folders of `dir` (license files sit in one folder per installation).
const listDirs = async (dir) => {
    try {
        const entries = await fs.readdir(dir, { withFileTypes: true });
        return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
    } catch (err) {
        if (err.code === 'ENOENT') return [];
        throw err;
    }
};

// Everything that goes into the archive from disk. Player logs (`_logs`) are
// left out: they are not content and can be large.
const collectFiles = async () => {
    const media = await listFiles(config.mediaDir, 'media');
    const thumbnails = await listFiles(config.thumbnailDir, 'media/_thumbnails');

    let licenses = await listFiles(config.licenseDir, 'licenses');
    for (const dir of await listDirs(config.licenseDir)) {
        licenses = licenses.concat(
            await listFiles(path.join(config.licenseDir, dir), `licenses/${dir}`)
        );
    }

    const files = [...media, ...thumbnails, ...licenses];
    return {
        files,
        totalSize: files.reduce((sum, f) => sum + f.size, 0),
        mediaCount: media.length,
        playlistCount: media.filter((f) => config.nestedPlaylist.test(path.basename(f.name)) &&
            f.name.endsWith('.json')).length
    };
};

const summarize = async (collected) => {
    const [assets, groups, labels, players] = await Promise.all([
        Asset.countDocuments(),
        Group.countDocuments(),
        Label.countDocuments(),
        Player.countDocuments()
    ]);

    return {
        totalSize: collected.totalSize,
        maxSize: config.exportMaxBytes,
        allowed: collected.totalSize <= config.exportMaxBytes,
        counts: {
            files: collected.mediaCount - collected.playlistCount,
            playlists: collected.playlistCount,
            assets,
            groups,
            labels,
            players
        }
    };
};

const formatSize = (bytes) => {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
    return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
};

// Export size and whether it is within the limit (GET /api/export)
export const getExportInfo = async (req, res) => {
    try {
        const summary = await summarize(await collectFiles());
        return rest.sendSuccess(res, 'Export details', summary);
    } catch (err) {
        console.error('Error reading export details:', err);
        return rest.sendError(res, 'Error reading export details', err);
    }
};

// Stream the zip (GET /api/export/download)
export const downloadExport = async (req, res) => {
    let collected, summary, db;
    try {
        collected = await collectFiles();
        summary = await summarize(collected);

        if (!summary.allowed) {
            res.status(413);
            return rest.sendError(
                res,
                `Content is ${formatSize(summary.totalSize)}, above the ` +
                `${formatSize(summary.maxSize)} export limit.`
            );
        }

        const settings = (await getSettingsModel()).toObject();
        // The archive is a plain file that gets copied around, so leave the
        // console/download password and the player ssh password out of it.
        delete settings.authCredentials;
        delete settings.sshPassword;

        db = {
            assets: await Asset.find().lean(),
            groups: await Group.find().lean(),
            labels: await Label.find().lean(),
            players: await Player.find().lean(),
            settings
        };
    } catch (err) {
        console.error('Error preparing export:', err);
        res.status(500);
        return rest.sendError(res, 'Error preparing export', err);
    }

    const stamp = new Date().toISOString().slice(0, 10);
    res.attachment(`pisignage-export-${stamp}.zip`);

    // Media is already compressed (video, jpeg), so store without deflating:
    // it costs far less CPU and the zip is about the same size.
    const archive = archiver('zip', { store: true });

    archive.on('warning', (err) => console.warn('Export warning:', err.message));
    archive.on('error', (err) => {
        // Headers are already sent, so the only signal left is a cut connection.
        console.error('Export failed:', err);
        res.destroy(err);
    });
    // Browser cancelled the download: stop reading files.
    res.on('close', () => {
        if (!res.writableFinished) archive.abort();
    });

    archive.pipe(res);

    archive.append(JSON.stringify({
        format: EXPORT_FORMAT,
        product: 'pisignage-open-server',
        exportedAt: new Date().toISOString(),
        installation: db.settings.installation || 'local',
        totalSize: summary.totalSize,
        counts: summary.counts
    }, null, 2), { name: 'manifest.json' });

    for (const [name, docs] of Object.entries(db)) {
        archive.append(JSON.stringify(docs, null, 2), { name: `db/${name}.json` });
    }

    for (const file of collected.files) {
        archive.file(file.path, { name: file.name });
    }

    archive.finalize();
};
