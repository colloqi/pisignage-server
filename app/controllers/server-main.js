import mongoose from 'mongoose';
import fs from 'fs/promises';
import path from 'path';
import util from 'util';
import * as rest from '../others/restware.js';
import config from '../../config/config.js';
import { emitMessage as emitMessageOld } from './server-socket.js';
import { emitMessage as emitMessageNew } from './server-socket-new.js';
import { emitMessage as emitMessageWS } from './server-socket-ws.js';
import { Player } from '../models/player.js';
import { Asset } from '../models/assets.js';

const playersToBeSynced = {};
const players = {};

export const getStatus = (req, res) => {
    return rest.sendSuccess(res, 'Dummy status', { server: true });
};

export const getSettings = () => {
};

export const saveSettings = () => {
};

const copyFile = (srcfile, dstfile) => fs.copyFile(srcfile, dstfile);

// Helper function to process each asset file
const processAssetFile = async (file, mediaPath, syncPath, installation) => {
    if (!file) return { processed: true, missing: false };

    const srcfile = path.join(mediaPath, file);
    const dstfile = path.join(syncPath, file);

    try {
        // Remove old destination file (ignore errors)
        await fs.unlink(dstfile).catch(() => {});

        // Check if source file exists
        const stats = await fs.stat(srcfile).catch(() => null);
        
        if (!stats || !stats.isFile()) {
            // File doesn't exist
            if (file.indexOf("TV_OFF") === -1) {
                return { processed: true, missing: true };
            }
            return { processed: true, missing: false };
        }

        // Copy the file
        await copyFile(srcfile, dstfile);
        return { processed: true, missing: false };
        
    } catch (err) {
        const errMessage = `Unable to copy playlist ${file} for ${installation}`;
        console.error(errMessage, err);
        throw new Error(errMessage, { cause: err });
    }
};

// Helper function to process special files
const processSpecialFile = async (file, mediaPath, syncPath) => {
    const srcPath = path.join(mediaPath, file);
    const dstPath = path.join(syncPath, file);

    try {
        // Remove old symlink (ignore errors)
        await fs.unlink(dstPath).catch(() => {});

        // Check if source file exists
        const stats = await fs.stat(srcPath).catch(() => null);
        
        if (!stats || !stats.isFile()) {
            return { added: false };
        }

        // Create symlink
        await fs.symlink(srcPath, dstPath).catch((err) => {
            if (err.code !== 'ENOENT') {
                console.log(`Error in creating symlink to ${file}`);
            }
        });

        return { added: true };
    } catch (err) {
        return { added: false };
    }
};

// Step 1: Validate and get players
const validateAndGetPlayers = async (group) => {
    if (!group.playlists || group.playlists.length === 0) {
        throw new Error("No Playlists assigned to the Group");
    }

    const data = await Player.find({ 'group._id': group._id });
    
    if (!data || data.length === 0) {
        throw new Error("No Players associated");
    }

    // Store players in lookup objects
    data.forEach((player) => {
        playersToBeSynced[player.cpuSerialNumber] = player;
    });
    players[group._id.toString()] = data;

    return data;
};

// Zone keys on a playlist asset that can hold another file (or a nested
// "__playlist.json") which must be synced along with the main file.
const ATTACH_ZONES = ['side', 'bottom', 'top', 'zone4', 'zone5', 'zone6'];

const readPlaylistFile = async (name) => {
    // Playlist names come from the group document; never let one escape mediaDir.
    if (!name || name !== path.basename(name)) return null;
    try {
        const raw = await fs.readFile(path.join(config.mediaDir, `__${name}.json`), 'utf8');
        return JSON.parse(raw);
    } catch (err) {
        return null; // missing or unreadable playlist: nothing to add for it
    }
};

// Build the list of files a group's players need from the group's playlists:
// every playlist asset, its zone attachments, nested playlists (one level),
// the playlist's own __<name>.json, its template and the group logo.
// Mirrors the UI's listFiles/collectGroupAssets so a deploy is correct no
// matter which client triggers it (issue #246).
export const collectGroupAssets = async (group) => {
    const files = [];
    const add = (f) => {
        if (typeof f === 'string' && f && f.indexOf('_system') !== 0 && !files.includes(f)) {
            files.push(f);
        }
    };
    const addRef = async (f) => {
        if (typeof f !== 'string' || !f) return;
        add(f);
        if (f.startsWith('__') && f.endsWith('.json')) {
            const nested = await readPlaylistFile(f.slice(2, -5));
            for (const na of (nested && Array.isArray(nested.assets) ? nested.assets : [])) {
                if (!na) continue;
                add(na.filename);
                for (const zone of ATTACH_ZONES) add(na[zone]);
            }
        }
    };

    for (const ref of group.playlists || []) {
        const name = typeof ref === 'string' ? ref : (ref && ref.name);
        if (!name) continue;
        if (name === 'TV_OFF') {
            // System playlist with no file on disk; players still expect the entry.
            add('__TV_OFF.json');
            continue;
        }
        const playlist = await readPlaylistFile(name);
        if (!playlist) continue;
        for (const asset of (Array.isArray(playlist.assets) ? playlist.assets : [])) {
            if (!asset) continue;
            await addRef(asset.filename);
            for (const zone of ATTACH_ZONES) await addRef(asset[zone]);
        }
        add(`__${name}.json`);
        add(playlist.templateName);
    }
    add(group.logo);
    return files;
};

// Step 1b: Rebuild group.assets on the server. Files the client listed in this
// request are kept as extras (API users may sync additional files), but the
// playlist-derived files are always present, so a client that sends a stale
// list, or none, still gets every file its playlists reference.
const resolveGroupAssets = async (group, clientAssets) => {
    const derived = await collectGroupAssets(group);
    const extras = (Array.isArray(clientAssets) ? clientAssets : [])
        .filter((f) => typeof f === 'string' && f && !derived.includes(f));
    group.assets = derived.concat([...new Set(extras)]);
};

// Step 2: Sync media files
const syncMediaFiles = async (installation, group) => {
    const syncPath = path.join(config.syncDir, installation, group.name);
    const mediaPath = path.join(config.mediaDir);

    // Create sync directory (recursive, ignore if exists)
    await fs.mkdir(syncPath, { recursive: true }).catch(() => {});

    const filesNotPresent = [];

    // Process each asset sequentially
    for (const file of group.assets) {
        const result = await processAssetFile(file, mediaPath, syncPath, installation);
        if (result.missing) {
            filesNotPresent.push(file);
        }
    }

    // Remove missing files from group.assets
    group.assets = group.assets.filter(file => !filesNotPresent.includes(file));
};

// Step 3: Clean old files
const cleanOldFiles = async (installation, group) => {
    const syncPath = path.join(config.syncDir, installation, group.name);

    try {
        const files = await fs.readdir(syncPath);
        
        // Filter out hidden files
        const visibleFiles = files.filter(file => file.charAt(0) !== '.');

        // Remove files not in group's asset list
        for (const file of visibleFiles) {
            if (!file) continue;
            
            if (group.assets.indexOf(file) === -1) {
                await fs.unlink(path.join(syncPath, file)).catch(() => {});
            }
        }
    } catch (err) {
        throw err;
    }
};

// Step 4: Add special files
const addSpecialFiles = async (installation, group) => {
    const specialFiles = ["brand_intro.mp4", "brand_intro_portrait.mp4", "welcome.ejs", "iot.zip"];
    const filesAdded = [];
    const syncPath = path.join(config.syncDir, installation, group.name);
    const mediaPath = path.join(config.mediaDir);

    for (const file of specialFiles) {
        const result = await processSpecialFile(
            file,
            mediaPath,
            syncPath
        );
        
        if (result.added) {
            filesAdded.push(file);
        }
    }

    // Add special files to group assets (once each, even if already listed)
    group.assets = group.assets.concat(filesAdded.filter((f) => !group.assets.includes(f)));
};

// Step 5: Get asset validity
const getAssetValidity = async (installation, group) => {
    try {
        const data = await Asset.find(
            {
                'validity.enable': true,
                'name': { $in: group.assets }
            },
            'name validity'
        ).lean();

        if (data && data.length > 0) {
            group.assetsValidity = data.map((asset) => ({
                name: asset.name,
                startdate: asset.validity.startdate,
                enddate: asset.validity.enddate,
                starthour: asset.validity.starthour,
                endhour: asset.validity.endhour
            }));
        } else {
            group.assetsValidity = [];
        }
    } catch (err) {
        group.assetsValidity = [];
        util.log(`Asset validity query error for ${installation}; ${err}`);
    }
};

// Step 6: Send sync to players
const sendSyncToPlayers = (group) => {
    const groupPlayers = players[group._id.toString()];
    
    groupPlayers.forEach((player) => {
        const emitMessage = player.webSocket 
            ? emitMessageWS 
            : (player.newSocketIo ? emitMessageNew : emitMessageOld);
            
        emitMessage(
            player.socket,
            'sync',
            group.playlists,
            group.assets,
            group.deployedTicker,
            group.logo,
            group.logox,
            group.logoy,
            group.combineDefaultPlaylist,
            group.omxVolume,
            group.loadPlaylistOnCompletion,
            group.assetsValidity
        );
    });
    
    console.log("sending sync event to players");
};

// Main deploy function - ES6 async/await version
export const deploy = async (installation, group, clientAssets) => {
    try {
        // Step 1: Validate and get players
        await validateAndGetPlayers(group);

        // Step 1b: Derive the asset list from the group's playlists
        await resolveGroupAssets(group, clientAssets);

        // Step 2: Sync media files
        await syncMediaFiles(installation, group);

        // Step 3: Clean old files
        await cleanOldFiles(installation, group);

        // Step 4: Add special files
        await addSpecialFiles(installation, group);

        // Step 5: Get asset validity
        await getAssetValidity(installation, group);

        // Set deployed state
        group.deployedAssets = group.assets;
        group.deployedPlaylists = group.playlists;
        group.deployedTicker = group.ticker;

        // Step 6: Send sync to players
        sendSyncToPlayers(group);

        return group;
    } catch (err) {
        console.log("Error in deploy: ", err);
        throw err;
    }
};
