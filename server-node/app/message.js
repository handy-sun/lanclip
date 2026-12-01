import config from './config.js';

export default {
    counter: 0,
    queue: [],
    /**
     * @param {*} item
     * @returns {Array} items pushed out of the queue to respect `server.history`
     */
    enqueue(item) {
        this.queue.push(item);
        this.counter++;
        const evicted = [];
        while (this.queue.length > config.server.history) {
            evicted.push(this.queue.shift());
        }
        return evicted;
    },
    /**
     * @return {*}
     */
    dequeue() {
        this.queue.shift();
    },
};
