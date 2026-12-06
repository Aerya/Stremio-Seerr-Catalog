/** Explicit, API-key-authenticated contract for the Scrob connector (v1). */
const { timingSafeEqual } = require('node:crypto');

function createHandlers({ db, apiKey, getDetails, getSeasons, checkStreams }) {
    const pending = new Map();
    const fail = (res, code, error) => res.status(code).json({ error });
    const publicStatus = media => ({
        exists: !!media,
        available: !!media?.streams_available,
    });
    function authorize(req, res, next) {
        const supplied = req.headers['x-api-key'];
        if (typeof supplied !== 'string' || !apiKey ||
            Buffer.byteLength(supplied) !== Buffer.byteLength(apiKey) ||
            !timingSafeEqual(Buffer.from(supplied), Buffer.from(apiKey))) {
            return fail(res, 401, 'Invalid API key');
        }
        res.set('Cache-Control', 'no-store');
        next();
    }
    function identity(req, res) {
        const id = Number(req.params.userId);
        if (!/^[1-9]\d*$/.test(req.params.userId) || !Number.isSafeInteger(id) || !db.getUserById(id)) {
            fail(res, 404, 'Unknown SeerrCatalog user');
            return null;
        }
        return id;
    }
    function mediaIdentity(req, res) {
        const userId = identity(req, res);
        if (!userId) return null;
        const tmdbId = Number(req.params.tmdbId);
        const type = req.params.type;
        if (!['movie', 'series'].includes(type) || !/^[1-9]\d*$/.test(req.params.tmdbId) || !Number.isSafeInteger(tmdbId)) {
            fail(res, 422, 'A TMDB movie or series ID is required');
            return null;
        }
        return { userId, type, tmdbId };
    }
    // Never use getMediaByTmdb's legacy NULL-user fallback for personal catalogues.
    const find = ({ userId, type, tmdbId }) => db.getFilteredMedia({ userId, type })
        .find(media => media.user_id === userId && media.tmdb_id === tmdbId);
    async function add(ids) {
        let existing = find(ids);
        if (existing) return { ...publicStatus(existing), created: false };
        const details = await getDetails(ids.tmdbId, ids.type, db);
        if (!details || !details.title || details.tmdb_id !== ids.tmdbId) {
            const error = new Error('Metadata unavailable'); error.status = 502; throw error;
        }
        const seasons = ids.type === 'series' ? await getSeasons(ids.tmdbId, db) : null;
        if (ids.type === 'series' && (!seasons || !Array.isArray(seasons.seasons) ||
            seasons.seasons.some(season => !Number.isSafeInteger(season.season_number) || season.season_number <= 0 ||
                !Number.isSafeInteger(season.episode_count) || season.episode_count < 0))) {
            const error = new Error('Season metadata unavailable'); error.status = 502; throw error;
        }
        // Metadata lookup awaits I/O; check again before writing.
        existing = find(ids);
        if (existing) return { ...publicStatus(existing), created: false };
        const media = db.db.transaction(() => {
            const entry = db.addMedia({ ...details, user_id: ids.userId, type: ids.type,
                tmdb_id: ids.tmdbId, status: 'pending', monitored: true });
            for (const season of seasons?.seasons || []) {
                for (let episode = 1; episode <= season.episode_count; episode++) {
                    db.addEpisode({ media_id: entry.id, season_number: season.season_number,
                        episode_number: episode, monitored: true });
                }
            }
            return entry;
        })();
        setImmediate(() => Promise.resolve().then(() => checkStreams(media, db, 'Scrob'))
            .catch(() => console.warn('[Scrob] Initial availability check failed')));
        return { ...publicStatus(media), created: true };
    }
    return {
        authorize,
        users(req, res) {
            res.json({ service: 'SeerrCatalog', apiVersion: 1, users: db.getAllUsers()
                .map(user => ({ id: user.id, name: user.display_name || user.username })) });
        },
        status(req, res) {
            const ids = mediaIdentity(req, res);
            if (ids) res.json(publicStatus(find(ids)));
        },
        async request(req, res) {
            const ids = mediaIdentity(req, res);
            if (!ids) return;
            // Catalogues track complete titles, not individual season requests.
            if (Object.keys(req.body || {}).length) return fail(res, 422, 'Only whole-title requests are supported');
            const key = `${ids.userId}:${ids.type}:${ids.tmdbId}`;
            try {
                if (!pending.has(key)) {
                    const task = add(ids).finally(() => pending.delete(key));
                    pending.set(key, task);
                }
                const result = await pending.get(key);
                res.status(result.created ? 201 : 200).json(result);
            } catch (error) {
                fail(res, error.status || 503, 'Unable to add this title to SeerrCatalog');
            }
        },
    };
}

function mount(app, dependencies) {
    const handlers = createHandlers(dependencies);
    const base = '/api/integrations/scrob/v1';
    app.use(base, handlers.authorize);
    app.get(`${base}/users`, handlers.users);
    app.get(`${base}/users/:userId/media/:type/:tmdbId`, handlers.status);
    app.post(`${base}/users/:userId/media/:type/:tmdbId`, handlers.request);
}

module.exports = { createHandlers, mount };
