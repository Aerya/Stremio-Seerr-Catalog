const express = require('express');
const path = require('path');
const db = require('../db');
const tmdb = require('../services/tmdb');
const { recordPrimaryLanguageUpgrade, recordStreamCheck, deleteMediaWithNotification, notifyRemoval } = require('../services/mediaEvents');

const router = express.Router();

// Serve static files with no-cache headers to prevent proxy caching
router.use(express.static(path.join(__dirname, '../../public'), {
    setHeaders: (res, filePath) => {
        // Prevent caching of HTML and JS files
        if (filePath.endsWith('.html') || filePath.endsWith('.js')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
}));

// API: Get catalog stats
router.get('/api/stats', (req, res) => {
    const { userId } = req.query;
    const counts = userId ? db.countMediaByUser(parseInt(userId)) : db.countMedia();
    res.json(counts);
});

// API: Get all media with filters
router.get('/api/media', (req, res) => {
    const { type, watched, available, userId } = req.query;

    const filters = {};
    if (type) filters.type = type;
    if (watched !== undefined) filters.watched = watched === 'true';
    if (available !== undefined) filters.available = available === 'true';
    if (userId) filters.userId = parseInt(userId);

    const media = db.getFilteredMedia(filters);
    res.json(media);
});



// API: Mark as watched
router.post('/api/media/:id/watched', (req, res) => {
    const id = parseInt(req.params.id);
    const { deleteAfter } = req.body || {};

    const media = db.getMediaById(id);
    if (!media) return res.status(404).json({ error: 'Not found' });

    const result = db.markAsWatched(id, deleteAfter);
    if (deleteAfter) notifyRemoval(media, result, 'watched', undefined, db);
    res.json(result || { success: true, deleted: deleteAfter });
});

// API: Mark as unwatched
router.delete('/api/media/:id/watched', (req, res) => {
    const id = parseInt(req.params.id);
    const media = db.getMediaById(id);
    if (!media) return res.status(404).json({ error: 'Not found' });

    const result = db.markAsUnwatched(id);
    res.json(result);
});

// API: Check streams for media
router.post('/api/media/:id/check-streams', async (req, res) => {
    const media = db.getMediaById(parseInt(req.params.id));
    if (!media) return res.status(404).json({ error: 'Not found' });

    try {
        const { checkStreamsAvailable } = require('../services/streamChecker');
        const result = await checkStreamsAvailable(media, db);
        await recordStreamCheck(db, media, result);
        res.json({ ...result, title: media.title });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Explicitly look for a primary-language version of an already available fallback title.
router.post('/api/media/:id/check-primary-streams', async (req, res) => {
    const media = db.getMediaById(parseInt(req.params.id));
    if (!media) return res.status(404).json({ error: 'Not found' });
    const { checkPrimaryStreams, getFilterPrefs } = require('../services/streamChecker');
    if (!media.streams_available || !media.stream_filters_detail?.subtitleFallbackUsed || !getFilterPrefs(db, media.user_id).languageTags.length) {
        return res.status(409).json({ error: 'A confirmed fallback version and primary language tags are required' });
    }
    try {
        const result = await checkPrimaryStreams(media, db);
        const upgraded = recordPrimaryLanguageUpgrade(db, media, result);
        res.json({ ...result, upgraded, title: media.title });
    } catch (_) {
        res.status(502).json({ error: 'Primary-language search failed; existing availability retained' });
    }
});

// Approve an observed single release; never manufacture availability for zero sources.
router.post('/api/media/:id/approve', async (req, res) => {
    const media = db.getMediaById(parseInt(req.params.id));
    if (!media) return res.status(404).json({ error: 'Not found' });
    if (media.streams_available) return res.json(media);
    if (media.stream_count < 1) return res.status(409).json({ error: 'Aucune release vérifiée à valider.' });
    const result = { available: true, conclusive: true, manualApproval: true,
        streamCount: media.stream_count, lastChecked: media.last_stream_check, addons: media.streams_detail || [],
        appliedFilters: media.stream_filters_detail || undefined };
    const stored = db.db.prepare('SELECT payload FROM remix_snapshots WHERE media_id = ?').get(media.id);
    const prior = stored ? JSON.parse(stored.payload) : null;
    if (prior?.checkedAt === media.last_stream_check) Object.defineProperty(result, 'remixReleases', { value: prior.releases });
    await recordStreamCheck(db, media, result);
    res.json(db.getMediaById(media.id));
});

// API: Delete media
router.delete('/api/media/:id', (req, res) => {
    const id = parseInt(req.params.id);
    const media = db.getMediaById(id);
    if (!media) return res.status(404).json({ error: 'Not found' });

    deleteMediaWithNotification(db, media, 'manual');
    console.log(`[WebUI] Media deleted: ${id} - ${media.title}`);
    res.json({ success: true, deleted: id });
});

// API: Check all streams
router.post('/api/check-all-streams', async (req, res) => {
    try {
        const { recheckUnavailableMedia } = require('../services/streamChecker');
        recheckUnavailableMedia(db).catch(console.error);
        res.json({ message: 'Started' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// API: Get users
router.get('/api/users', (req, res) => {
    res.json(db.getAllUsers());
});

// API: Get/Set settings
router.get('/api/settings/:key', (req, res) => {
    if ((req.params.key.startsWith('ether_remix_') || req.params.key.startsWith('apprise_') || req.params.key.startsWith('supplemental_') || req.params.key === 'review_mention')) return res.status(403).json({ error: 'Use integration settings' });
    const value = db.getSetting(req.params.key);
    res.json({ key: req.params.key, value });
});

router.put('/api/settings/:key', (req, res) => {
    if ((req.params.key.startsWith('ether_remix_') || req.params.key.startsWith('apprise_') || req.params.key.startsWith('supplemental_') || req.params.key === 'review_mention')) return res.status(403).json({ error: 'Use integration settings' });
    const { value } = req.body;
    db.setSetting(req.params.key, value);
    res.json({ success: true });
});

router.get('/api/settings', (req, res) => {
    const settings = db.getAllSettings();
    for (const key of Object.keys(settings)) {
        if (key.startsWith('ether_remix_') || key.startsWith('apprise_') || key.startsWith('supplemental_') || key === 'review_mention') delete settings[key];
    }
    res.json(settings);
});

// ============== Discord Webhook API ==============

const discord = require('../services/discord');
const notifications = require('../services/notifications');
router.get('/api/notifications', (req, res) => res.json(notifications.settings()));
router.put('/api/notifications', (req, res) => {
    try { notifications.save(req.body); res.json({ success: true }); }
    catch (error) { res.status(400).json({ error: error.message }); }
});
router.post('/api/notifications/test', async (req, res) => {
    try {
        const sent = await notifications.sendApprise('SeerrCatalog', 'Notification de test', 'success');
        res.status(sent ? 200 : 400).json(sent ? { success: true } : { error: 'Apprise désactivé ou non configuré' });
    } catch (_) { res.status(502).json({ error: 'Échec de livraison Apprise. Vérifiez l’adresse et les destinations.' }); }
});

// Get all webhooks (masked for security)
router.get('/api/discord/webhooks', (req, res) => {
    const webhooks = discord.getWebhookUrls();
    // Mask webhook URLs for security (show only last 8 chars)
    const masked = webhooks.map(url => {
        const lastPart = url.split('/').pop();
        return {
            id: lastPart.substring(0, 8),
            masked: `...${lastPart.substring(lastPart.length - 8)}`,
            full: url // Only for deletion reference
        };
    });
    res.json(masked);
});

// Add webhook
router.post('/api/discord/webhooks', (req, res) => {
    const { url } = req.body;
    try {
        discord.addWebhookUrl(url);
        res.json({ success: true });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

// Remove webhook
router.delete('/api/discord/webhooks', (req, res) => {
    const { url } = req.body;
    try {
        discord.removeWebhookUrl(url);
        res.json({ success: true });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

// Test webhook
router.post('/api/discord/test', async (req, res) => {
    try {
        await discord.sendTestNotification();
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Get/Set notification settings
router.get('/api/discord/settings', (req, res) => {
    res.json({
        enabled: discord.isNotificationsEnabled(),
        language: discord.getNotificationLanguage()
    });
});

router.put('/api/discord/settings', (req, res) => {
    const { enabled, language } = req.body;
    if (enabled !== undefined) {
        discord.setNotificationsEnabled(enabled);
    }
    if (language !== undefined) {
        discord.setNotificationLanguage(language);
    }
    res.json({ success: true });
});

// API: Get/Set auto_cleanup per user
router.get('/api/users/:userId/auto-cleanup', (req, res) => {
    const userId = parseInt(req.params.userId);
    const value = db.getSetting(`auto_cleanup_${userId}`);
    res.json({ enabled: value === 'true' });
});

router.put('/api/users/:userId/auto-cleanup', (req, res) => {
    const userId = parseInt(req.params.userId);
    const { enabled } = req.body;
    db.setSetting(`auto_cleanup_${userId}`, enabled ? 'true' : 'false');
    res.json({ success: true });
});

// API: Trigger manual watched sync from Stremio
router.post('/api/sync-watched', async (req, res) => {
    try {
        const { syncWatchedState } = require('../services/streamChecker');
        syncWatchedState(db).catch(console.error);
        res.json({ message: 'Sync started' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// API: Config status
router.get('/api/config', (req, res) => {
    const tmdbKey = tmdb.getApiKey(db);
    res.json({
        tmdbConfigured: tmdb.isConfigured(db),
        tmdbKey: tmdbKey ? '•'.repeat(Math.min(tmdbKey.length, 20)) : null,
        baseUrl: (process.env.BASE_URL || '').replace(/\/+$/, ''),
        apiKey: process.env.API_KEY || 'seerrcatalog-api-key',
        version: '1.4.0'
    });
});

// Login page
router.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, '../../public/login.html'));
});

// Home
router.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../../public/index.html'));
});

module.exports = router;
