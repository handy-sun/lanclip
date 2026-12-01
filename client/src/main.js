import Vue from 'vue';
import App from './App.vue';
import router from './router';
import vuetify from './plugins/vuetify';
import websocket from './websocket';
import axios from 'axios';
import VueAxios from 'vue-axios';
import linkifyHtml from 'linkify-html';

import {
    prettyFileSize,
    percentage,
    formatTimestamp,
} from './util';

import 'typeface-roboto/index.css';

Vue.config.productionTip = false;
localStorage.removeItem('auth');

// Created once: matchMedia() allocates a new MediaQueryList on every call, and
// useDark is re-evaluated by the one-second tick below.
const PREFERS_DARK = typeof matchMedia === 'function'
    ? matchMedia('(prefers-color-scheme:dark)')
    : null;

Vue.use(VueAxios, axios);

/**
 * Linkifies the element's current HTML and remembers the result, so the update
 * hook can skip re-parsing when `v-html` left the DOM untouched. The directive
 * used to run on every patch of every message card.
 * @param {HTMLElement} el
 * @param {Object} binding
 */
const applyLinkified = (el, binding) => {
    const source = el.innerHTML;
    const output = linkifyHtml(source, binding.value);
    if (output !== source) {
        el.innerHTML = output;
    }
    el.__linkifiedHtml = output;
};

Vue.directive('linkified', {
    bind: applyLinkified,
    update(el, binding) {
        if (el.innerHTML === el.__linkifiedHtml) return;
        applyLinkified(el, binding);
    },
});
Vue.filter('prettyFileSize', prettyFileSize);
Vue.filter('percentage', percentage);
Vue.filter('formatTimestamp', formatTimestamp);

const app = new Vue({
    mixins: [websocket],
    data() {
        return {
            date: new Date,
            dark: null,
            config: {
                version: '',
                history: 0,
                text: {
                    limit: 0,
                },
                file: {
                    expire: 0,
                    chunk: 0,
                    limit: 0,
                },
            },
            send: {
                text: '',
                files: [],
            },
            received: [],
            device: [],
        };
    },
    router,
    vuetify,
    render: h => h(App),
    watch: {
        dark(newval) {
            this.applyDarkTheme();
            localStorage.setItem('darkmode', newval);
        },
    },
    computed: {
        useDark: {
            cache: false,
            get() {
                switch (this.dark) {
                    case 'enable':
                        return true;
                    case 'disable':
                        return false;
                    case 'time':
                        let hour = this.date.getHours();
                        return hour >= 19 || hour < 7;
                    case 'prefer':
                        return !!PREFERS_DARK && PREFERS_DARK.matches;
                    default:
                        return false;
                }
            },
        },
    },
    methods: {
        /**
         * Vuetify 2's `theme.dark` setter (vuetify/lib/services/theme/index.js) has no
         * equality check: every assignment regenerates the whole ~16 KB theme
         * stylesheet and rewrites it into a <style> element, forcing a full-document
         * style recalc. Only write when the value actually changes.
         */
        applyDarkTheme() {
            const dark = this.useDark;
            if (this.$vuetify.theme.dark !== dark) {
                this.$vuetify.theme.dark = dark;
            }
        },
    },
    mounted() {
        this.dark = localStorage.getItem('darkmode') || 'prefer';
        // Apply unconditionally once so the stored preference wins over Vuetify's
        // initial light theme, then keep it in sync through the guarded setter.
        this.$vuetify.theme.dark = this.useDark;
        if (PREFERS_DARK && typeof PREFERS_DARK.addEventListener === 'function') {
            PREFERS_DARK.addEventListener('change', this.applyDarkTheme);
        }
        setInterval(() => {
            this.date = new Date;
            this.applyDarkTheme();
        }, 1000);
    },
})

app.$mount('#app');
