<template lang="pug">
  .quota-panel.panel.panel-default
    .panel-heading
      strong {{ $root.lang.quotaUsage }}
      button.btn.btn-xs.btn-default.pull-right.quota-refresh(
        type='button',
        :disabled='loading',
        :title='$root.lang.quotaRefresh',
        @click='fetchUsage()'
      )
        icon.fa-fw(name='sync-alt')
        span.hidden-xs  {{ $root.lang.quotaRefresh }}
    .panel-body
      .form-group
        label(for='quotaUserId') {{ $root.lang.userId }}
        input#quotaUserId.form-control.input-sm(
          type='text',
          :value='userId',
          :disabled='loading',
          maxlength='128',
          autocomplete='off',
          @input='setUserId($event.target.value)'
        )
      .quota-usage(v-if='usage')
        .quota-line
          strong {{ $root.lang.quotaUsed }}:
          | {{ formatBytes(usage.usedBytes) }}
          span.pull-right
            template(v-if='usage.storageLimit != null')
              | {{ $root.lang.quotaStorageLimit }}: {{ formatBytes(usage.storageLimit) }}
            template(v-else)
                | {{ $root.lang.quotaStorageLimit }}: {{ $root.lang.quotaUnlimited }}
        .progress.quota-progress
          .progress-bar(:class='progressClass', :style='{ width: percent + `%` }')
            span(v-if='percent > 8') {{ percent }}%
        p.text-muted.small.quota-remaining(v-if='usage.availableBytes != null')
          | {{ $root.lang.quotaRemaining }}: {{ formatBytes(usage.availableBytes) }}
        p.text-muted.small.quota-retention
          | {{ $root.lang.quotaRetentionLimit }}: {{ retentionText }}
      .alert.alert-danger.quota-error(v-if='error')
        icon.fa-fw(name='exclamation-triangle')
        |  {{ error }}
</template>

<script type="text/babel">
  import { mapState } from 'vuex';
  import 'vue-awesome/icons/sync-alt';
  import 'vue-awesome/icons/exclamation-triangle';

  export default {
    name: 'QuotaPanel',

    data () {
      return {
        usage: null,
        loading: false,
        error: ''
      };
    },

    computed: {
      ...mapState('upload', ['userId']),
      uploadState () {
        return this.$store.state.state;
      },
      percent () {
        if (!this.usage || this.usage.usagePercent == null) return 0;
        return Math.min(100, Math.max(0, this.usage.usagePercent));
      },
      progressClass () {
        if (this.usage && this.usage.exceeded) return 'progress-bar-danger';
        if (this.percent >= 85) return 'progress-bar-warning';
        return 'progress-bar-success';
      },
      retentionText () {
        const seconds = this.usage && this.usage.retentionLimit;
        if (seconds == null) return this.$root.lang.quotaUnlimited;
        const days = Math.floor(seconds / 86400);
        const hours = Math.floor((seconds % 86400) / 3600);
        if (days > 0) return `${ days } ${ this.$root.lang.quotaDays || 'days' }`;
        if (hours > 0) return `${ hours } ${ this.$root.lang.quotaHours || 'hours' }`;
        return `${ seconds } ${ this.$root.lang.quotaSeconds || 'seconds' }`;
      }
    },

    mounted () {
      this.fetchUsage();
    },

    watch: {
      uploadState (state) {
        if (state === 'uploaded') this.fetchUsage();
      }
    },

    methods: {
      formatBytes (bytes) {
        const value = Number(bytes) || 0;
        if (value < 1024) return `${ value } B`;
        const units = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];
        let size = value;
        let unit = 0;
        while (size >= 1024 && unit < units.length - 1) {
          size /= 1024;
          unit += 1;
        }
        return `${ size.toFixed(unit === 0 ? 0 : 2) } ${ units[unit] }`;
      },

      applyRetentionCap () {
        if (!this.usage || this.usage.retentionLimit == null) return;
        const cap = Number(this.usage.retentionLimit);
        const current = this.$store.state.upload.retention;
        if (current === 'one-time' || Number(current) <= cap) return;

        const retentions = (this.$store.state.config && this.$store.state.config.retentions) || {};
        const allowed = Object.keys(retentions)
          .filter(key => key !== 'one-time')
          .map(Number)
          .filter(value => Number.isInteger(value) && value > 0 && value <= cap)
          .sort((a, b) => b - a);
        const defaultRetention = Number(this.$store.state.config && this.$store.state.config.defaultRetention);
        let next = allowed[0] ? String(allowed[0]) : 'one-time';
        if (Number.isInteger(defaultRetention) && defaultRetention > 0 && defaultRetention <= cap) {
          next = String(defaultRetention);
        }
        this.$store.commit('upload/RETENTION', next);
      },

      setUserId (value) {
        this.$store.commit('upload/USER_ID', value);
        this.usage = null;
        this.fetchUsage();
      },

      httpGet (url) {
        return new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', url);
          const pass = this.$store.state.config && this.$store.state.config.uploadPass;
          if (pass) xhr.setRequestHeader('x-passwd', pass);
          xhr.onload = () => {
            if (xhr.status === 200) {
              try {
                resolve(JSON.parse(xhr.responseText));
              } catch (e) {
                reject(e);
              }
            } else {
              reject(new Error(`${ xhr.status } ${ xhr.statusText }`));
            }
          };
          xhr.onerror = () => reject(new Error('Network error'));
          xhr.send();
        });
      },

      async fetchUsage () {
        const userId = String(this.userId || '').trim();
        if (!userId) {
          this.error = this.$root.lang.userId || 'User ID is required.';
          return;
        }
        this.loading = true;
        this.error = '';
        try {
          this.usage = await this.httpGet(`quota.json?userId=${ encodeURIComponent(userId) }`);
          this.$store.commit('upload/SET_QUOTA_POLICY', this.usage);
          this.applyRetentionCap();
        } catch (e) {
          this.usage = null;
          this.error = this.$root.lang.quotaLoadError || 'Unable to load quota usage.';
        } finally {
          this.loading = false;
        }
      }
    }
  };
</script>

<style scoped>
  .quota-panel {
    margin-top: 15px;
  }
  .quota-line {
    margin-bottom: 8px;
  }
  .quota-progress {
    margin-bottom: 8px;
  }
  .quota-remaining,
  .quota-retention {
    margin-bottom: 4px;
  }
  .quota-error {
    margin-bottom: 0;
  }
</style>
