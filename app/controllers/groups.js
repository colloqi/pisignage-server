

import mongoose from 'mongoose';
import { Group } from '../models/group.js';
import fs from 'fs';
import config from '../../config/config.js';
import * as rest from '../others/restware.js';
import path from 'path';
import * as serverMain from './server-main.js';
import * as licenses from './licenses.js';

let installation;

const initializeInstallation = async () => {
    try {
        const settings = await licenses.getSettingsModel();
        installation = settings.installation || "local";
    } catch (err) {
        console.error('Error loading settings:', err);
        installation = "local"; // fallback
    }
};

// Initialize at module load so `installation` is ready for all functions
initializeInstallation();

export const newGroup = async (group) => {
      // Ensure installation is initialized (safety check)
      if (!installation) await initializeInstallation();
    try {
        // Find existing group by name
        let object = await Group.findOne({ name: group.name });
        
        if (!object) {
            // No existing group found, create new one
            object = new Group(group);
        } else {
            // Existing group found, merge new data into it
            Object.assign(object, group);
        }
        
        // Validate group name exists
        if (!object.name) {
            console.log("can not be null: " + object.name);
            throw new Error('Unable to create a group folder in server: ' + object.name);
        }
        
        // Create sync folder for the group
        const folderPath = path.join(config.syncDir, installation, object.name);
        
        try {
            await fs.promises.mkdir(folderPath, { recursive: true });
        } catch (err) {
            if (err.code !== 'EEXIST') {
                throw new Error('Unable to create a group folder in server: ' + err);
            }
            // If folder exists (EEXIST), continue
        }
        
        // Save the group to database
        const data = await object.save();
        return data;
        
    } catch (err) {
        throw err;
    }
};

export const loadObject = async (req, res, next, id) => {
    try {
        const object = await Group.load(id);
        if (!object) {
            return rest.sendError(res, 'Unable to get group details', new Error('Group not found'));
        }
        req.object = object;
        next();
    } catch (err) {
        return rest.sendError(res, 'Unable to get group details', err);
    }
};

export const index = async (req, res) => {
    try {
        const criteria = {};
        
        if (req.query['string']) {
            // Escape regex metacharacters so the query is a literal substring
            // match — prevents regex injection / ReDoS from user input.
            const escaped = req.query['string'].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            criteria['name'] = new RegExp(escaped, "i");
        }
        
        if (req.query['all']) {
            criteria['all'] = true;
        }
        
        const page = req.query['page'] > 0 ? req.query['page'] : 0;
        const perPage = req.query['per_page'] || 500;
        
        const options = {
            perPage: perPage,
            page: page,
            criteria: criteria
        };
        
        const groups = await Group.list(options);
        return rest.sendSuccess(res, 'Sending Group list', groups);
    } catch (err) {
        return rest.sendError(res, 'Unable to get Group list', err);
    }
};


export const getObject = (req, res) => {
    const object = req.object;
    if (object) {
        return rest.sendSuccess(res, 'Group details', object);
    } else {
        return rest.sendError(res, 'Unable to retrieve Group details');
    }
};


    


export const createObject = async (req, res) => {
    const object = req.body;
    try {
        const data = await newGroup(object);
        return rest.sendSuccess(res, 'new Group added successfully', data);
    } catch (err) {
        return rest.sendError(res, 'Error creating Group', err);
    }
};


export const updateObject = async (req, res) => {
    try {
        if (!installation) await initializeInstallation();
        const object = req.object;
        delete req.body.__v; // do not copy version key

        // Create new folder if name is changing
        if (req.body.name && (object.name !== req.body.name)) {
            const newFolderPath = path.join(config.syncDir, installation, req.body.name);
            try {
                await fs.promises.mkdir(newFolderPath, { recursive: true });
            } catch (err) {
                if (err.code !== 'EEXIST') {
                    console.log('Unable to create a group folder in server: ' + err);
                }
            }
        }
        
        // Merge request body into object (replaces _.extend)
        Object.assign(object, req.body);
        
        // Save the object. The deployed* fields are not touched here: deploy()
        // sets them once it succeeds, so a failed deploy leaves players on the
        // last good one (#247).
        await object.save();
        
        // If deploying, run the deploy first, then persist what it produced.
        // deploy() drops assets missing from the media folder, appends the
        // brand/special files and computes assetsValidity, so these fields must
        // be written after it runs (as the pre-ES6 code did) — otherwise the
        // stored deployedAssets/assetsValidity are stale.
        if (req.body.deploy) {
            // The server derives the asset list from the group's playlists;
            // assets sent in this request are only kept as extras (#246).
            await serverMain.deploy(installation, object, req.body.assets);
            object.lastDeployed = Date.now();

            await Group.updateOne(
                { _id: object._id },
                {
                    $set: {
                        lastDeployed: object.lastDeployed,
                        assets: object.assets,
                        deployedPlaylists: object.deployedPlaylists,
                        deployedAssets: object.deployedAssets,
                        deployedTicker: object.deployedTicker,
                        assetsValidity: object.assetsValidity
                    }
                }
            );
        }
        
        return rest.sendSuccess(res, 'updated Group details', object);
        
    } catch (err) {
        return rest.sendError(res, 'Unable to update Group', err);
    }
};


export const deleteObject = async (req, res) => {
    if (!req.object || req.object.name == "default")
        return rest.sendError(res,'No group specified or can not remove default group');
    const object = req.object;
    try {
        await object.deleteOne();
        return rest.sendSuccess(res, 'Group record deleted successfully');
    } catch (err) {
        return rest.sendError(res, 'Unable to remove Group record', err);
    }
};