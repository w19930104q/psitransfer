import Vue from 'vue';
import Admin from './Admin.vue';
import Icon from 'vue-awesome/components/Icon'
import { httpGet } from './common/util';

function parseDate(str) {
  if(!str) return str;
  return new Date(str);
}

function formatDate(dt) {
  if(dt === null) return "";
  const f = function(d) {
    return d < 10 ? '0' + d : d;
  };
  return dt.getFullYear() + '-' + f(dt.getMonth() + 1) + '-' + f(dt.getDate()) + ' ' + f(dt.getHours()) + ':' + f(dt.getMinutes());
}
function isDate(d) {
  return Object.prototype.toString.call(d) === '[object Date]';
}

Vue.filter('date', function(val, format) {
  if(!isDate(val)) {
    val = parseDate(val);
  }
  return isDate(val) ? formatDate(val, format) : val;
});

Vue.component('icon', Icon);

const app = new Vue({
  el: '#admin',
  data: {
    baseURI: document.head.getElementsByTagName('base')[0].href,
    lang: {}
  },
  render: h => h(Admin)
});

httpGet('lang.json')
  .then(lang => { app.lang = lang; })
  .catch(error => console.error('Failed to load admin translations', error));

window.PSITRANSFER_VERSION = PSITRANSFER_VERSION;
