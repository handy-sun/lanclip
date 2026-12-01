/**
 * The server keeps at most `server.history` messages and silently drops the rest, so
 * the browser has to apply the same bound. Otherwise a long-lived tab keeps every
 * message it has ever seen, and each message costs hundreds of kilobytes of heap
 * plus a Vuetify card.
 */

/**
 * @param {*} history the value reported by the server, if any
 * @param {Number} fallback used when the server reports nothing usable
 * @returns {Number}
 */
const resolveReceivedLimit = (history, fallback) => {
    const limit = Number(history);
    return Number.isFinite(limit) && limit > 0 ? limit : fallback;
};

/**
 * Drops the oldest messages, which sit at the end of the newest-first list.
 * @param {Array} received
 * @param {Number} limit
 * @returns {Array} the same array, trimmed in place
 */
const trimReceived = (received, limit) => {
    if (received.length > limit) {
        received.splice(limit);
    }
    return received;
};

module.exports = {
    resolveReceivedLimit,
    trimReceived,
};
