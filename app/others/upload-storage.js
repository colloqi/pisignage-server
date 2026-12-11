import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

const TRACKED = Symbol('uploadTempFiles');

/**
 * Multer storage engine equivalent to `multer({ dest })` (random hex temp name
 * in `destination`), except that it cleans up after an aborted request.
 *
 * Stock multer never notices a client that disconnects mid-upload (cancelled
 * upload, client-side timeout, dropped link): the half-written temp file stays
 * in the media directory forever. Here every temp file of a request is tracked
 * and, if the connection closes before the body was fully received, all of
 * them are deleted — the request handler never runs in that case, so nothing
 * else would ever rename or remove them.
 */
export default function abortSafeDiskStorage(destination) {
    fs.mkdirSync(destination, { recursive: true });

    const track = (req) => {
        if (req[TRACKED]) return req[TRACKED];

        const tracked = new Map(); // path -> write stream
        req[TRACKED] = tracked;

        req.once('close', () => {
            if (req.complete) return; // whole body arrived; handler owns the files

            for (const [filePath, stream] of tracked) {
                // Remove only once the fd is released, so the unlink can't race
                // an in-flight write.
                const remove = () => fs.unlink(filePath, (err) => {
                    if (err && err.code !== 'ENOENT') {
                        console.error(`Unable to remove partial upload ${filePath}:`, err.message);
                    }
                });
                if (stream.closed) remove();
                else {
                    stream.once('close', remove);
                    stream.destroy();
                }
            }
            if (tracked.size) {
                console.log(`Upload aborted by client, removed ${tracked.size} partial file(s)`);
            }
            tracked.clear();
        });

        return tracked;
    };

    return {
        _handleFile(req, file, cb) {
            const filename = crypto.randomBytes(16).toString('hex');
            const finalPath = path.join(destination, filename);
            const outStream = fs.createWriteStream(finalPath);

            track(req).set(finalPath, outStream);

            file.stream.pipe(outStream);
            outStream.on('error', cb);
            outStream.on('finish', () => {
                cb(null, {
                    destination,
                    filename,
                    path: finalPath,
                    size: outStream.bytesWritten
                });
            });
        },

        _removeFile(req, file, cb) {
            const filePath = file.path;
            req[TRACKED]?.delete(filePath);

            delete file.destination;
            delete file.filename;
            delete file.path;

            fs.unlink(filePath, cb);
        }
    };
}
