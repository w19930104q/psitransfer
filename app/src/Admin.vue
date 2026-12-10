<template lang="pug">
  .download-app
    a.btn.btn-sm.btn-info.btn-admin-refresh(@click='login()', title='Refresh', v-if="loggedIn")
      icon(name="sync-alt")

    .alert.alert-danger(v-show="error")
      strong
        icon.fa-fw(name="exclamation-triangle")
        |  {{ error }}
    form.well(v-if='!loggedIn', @submit.stop.prevent="login")
      h3 Password
      .form-group
        input.form-control(type='password', v-model='password', autofocus="")
      p.text-danger(v-show='passwordWrong')
        strong Access denied!
      |
      button.btn.btn-primary(type="submit", :disabled="!password")
        icon.fa-fw(name="sign-in-alt")
        |  login

    div(v-if="loggedIn")
      .panel.panel-default.quota-admin-panel
        .panel-heading
          strong {{ $root.lang.adminUserQuotas }}
          button.btn.btn-xs.btn-default.pull-right(
            type='button',
            :disabled='quotaLoading',
            @click='fetchQuotas()'
          )
            icon.fa-fw(name="sync-alt")
            | {{ $root.lang.quotaRefresh }}
        .panel-body
          .alert.alert-danger(v-if='quotaError')
            strong {{ quotaError }}
          table.table.table-condensed.table-quota
            thead
              tr
                th {{ $root.lang.adminQuotaUser }}
                th {{ $root.lang.adminQuotaUsed }}
                th {{ $root.lang.adminQuotaStorageGb }}
                th {{ $root.lang.adminQuotaRetentionDays }}
                th {{ $root.lang.adminQuotaFiles }}
                th {{ $root.lang.adminQuotaUpdated }}
                th
            tbody
              tr(v-for='q in quotaList', :key='q.userId')
                td.quota-user {{ q.userId }}
                td.text-nowrap {{ formatQuotaBytes(q.usedBytes) }}
                td.quota-input-cell
                  input.form-control.input-sm(
                    type='number',
                    min='0',
                    step='1',
                    :value='quotaEditValue(q.userId, "storageGb")',
                    @input='setQuotaEdit(q.userId, "storageGb", $event.target.value)'
                  )
                td.quota-input-cell
                  input.form-control.input-sm(
                    type='number',
                    min='0.01',
                    step='1',
                    :value='quotaEditValue(q.userId, "retentionDays")',
                    @input='setQuotaEdit(q.userId, "retentionDays", $event.target.value)'
                  )
                td {{ q.fileCount }}
                td.text-nowrap {{ q.updatedAt | date }}
                td
                  button.btn.btn-xs.btn-primary(
                    type='button',
                    :disabled='quotaSaving === q.userId',
                    @click='saveQuota(q.userId)'
                  )
                    | {{ quotaSaving === q.userId ? $root.lang.quotaSaving : $root.lang.adminQuotaSave }}
      table.table.table-hover
        thead
          tr
            th SID
            th Created
            th Downloaded
            th Expire
            th Size
        template(v-for="(bucket, sid) in db")
          tbody(:class="{expanded: expand===sid}")
            tr.bucket(@click="expandView(sid)")
              td
                | {{ sid }}
                icon.pull-right(name="key", v-if="sum[sid].password", title="Password protected")
              td {{ sum[sid].created | date }}
              td
                template(v-if="sum[sid].lastDownload") {{ sum[sid].lastDownload | date}}
                template(v-else="") -
              td
                template(v-if="typeof sum[sid].firstExpire === 'number'") {{ sum[sid].firstExpire | date }}
                template(v-else)  {{ sum[sid].firstExpire }}
              td.text-right {{ humanFileSize(sum[sid].size) }}
          tbody.expanded(v-if="expand === sid")
            template(v-for="file in bucket")
              tr.file
                td {{ file.metadata.name }}
                td {{+file.metadata.createdAt | date}}
                td
                  template(v-if="file.metadata.lastDownload") {{ +file.metadata.lastDownload | date}}
                  template(v-else="") -
                td
                  template(v-if="typeof file.expireDate === 'number'") {{ file.expireDate | date }}
                  template(v-else) {{ file.expireDate }}
                td.text-right {{ humanFileSize(file.size) }}
        tfoot
          tr
            td(colspan="3")
            td.text-right(colspan="2") Sum: {{ humanFileSize(sizeSum) }}

</template>


<script>
  import 'vue-awesome/icons/exclamation-triangle';
  import 'vue-awesome/icons/sync-alt';
  import 'vue-awesome/icons/sign-in-alt';
  import 'vue-awesome/icons/key';


  export default {
    name: 'app',

    data () {
      return {
        db: {},
        sum: {},
        loggedIn: false,
        password: '',
        error: '',
        passwordWrong: false,
        expand: false,
        sizeSum: 0,
        quotas: {},
        quotaEdits: {},
        quotaLoading: false,
        quotaSaving: null,
        quotaError: ''
      }
    },

    computed: {
      quotaList() {
        return Object.values(this.quotas).sort((a, b) => String(a.userId).localeCompare(String(b.userId)));
      }
    },

    methods: {
      expandView(sid) {
        if(this.expand === sid) return this.expand = false;
        this.expand = sid;
      },

      login() {
        if(!this.password) return;
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'admin/data.json');
        xhr.setRequestHeader("x-passwd", this.password);
        xhr.onload = () => {
          if(xhr.status === 200) {
            try {
              this.db = JSON.parse(xhr.responseText);
              this.loggedIn = true;
              this.error = '';
              this.passwordWrong = false;
              this.expandDb();
              this.fetchQuotas();
            }
            catch(e) {
              this.error = e.toString();
            }
          } else {
            if(xhr.status === 403) this.passwordWrong = true;
            else this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.send();
      },

      fetchQuotas() {
        if (!this.password) return;
        this.quotaLoading = true;
        this.quotaError = '';
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'admin/user-quotas.json');
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.onload = () => {
          this.quotaLoading = false;
          if (xhr.status === 200) {
            try {
              this.quotas = JSON.parse(xhr.responseText);
              this.quotaEdits = {};
              Object.keys(this.quotas).forEach(userId => {
                const quota = this.quotas[userId];
                this.$set(this.quotaEdits, userId, {
                  storageGb: this.bytesToGbInput(quota.storageLimit),
                  retentionDays: this.secondsToDaysInput(quota.retentionLimit),
                });
              });
            } catch (e) {
              this.quotaError = e.toString();
            }
          } else {
            this.quotaError = `${ xhr.status } ${ xhr.statusText }: ${ xhr.responseText }`;
          }
        };
        xhr.onerror = () => {
          this.quotaLoading = false;
          this.quotaError = this.$root.lang.quotaLoadError || 'Unable to load quota usage.';
        };
        xhr.send();
      },

      bytesToGbInput(bytes) {
        if (bytes === null || bytes === undefined) return '';
        return Number((Number(bytes) / (1024 ** 3)).toFixed(2));
      },

      secondsToDaysInput(seconds) {
        if (seconds === null || seconds === undefined) return '';
        return Number((Number(seconds) / 86400).toFixed(2));
      },

      quotaEditValue(userId, field) {
        const edit = this.quotaEdits[userId];
        return edit ? edit[field] : '';
      },

      setQuotaEdit(userId, field, value) {
        if (!this.quotaEdits[userId]) {
          this.$set(this.quotaEdits, userId, { storageGb: '', retentionDays: '' });
        }
        this.$set(this.quotaEdits[userId], field, value);
      },

      saveQuota(userId) {
        const edit = this.quotaEdits[userId] || {};
        const storageInput = edit.storageGb === undefined || edit.storageGb === null ? '' : String(edit.storageGb).trim();
        const retentionInput = edit.retentionDays === undefined || edit.retentionDays === null ? '' : String(edit.retentionDays).trim();

        let storageLimit = null;
        let retentionLimit = null;
        if (storageInput !== '') {
          const gb = Number(storageInput);
          if (!Number.isFinite(gb) || gb < 0) {
            this.quotaError = this.$root.lang.adminQuotaStorageGb || 'Storage limit must be a non-negative number.';
            return;
          }
          storageLimit = Math.round(gb * 1024 ** 3);
        }
        if (retentionInput !== '') {
          const days = Number(retentionInput);
          if (!Number.isFinite(days) || days <= 0) {
            this.quotaError = this.$root.lang.adminQuotaRetentionDays || 'Retention limit must be a positive number.';
            return;
          }
          retentionLimit = Math.round(days * 86400);
        }

        this.quotaSaving = userId;
        this.quotaError = '';
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `admin/users/${ encodeURIComponent(userId) }/quota`);
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.onload = () => {
          this.quotaSaving = null;
          if (xhr.status === 200) {
            this.fetchQuotas();
          } else {
            let message = `${ xhr.status } ${ xhr.statusText }`;
            try {
              message = JSON.parse(xhr.responseText).message || message;
            } catch (e) {}
            this.quotaError = message;
          }
        };
        xhr.onerror = () => {
          this.quotaSaving = null;
          this.quotaError = this.$root.lang.quotaSaveError || 'Unable to update quota.';
        };
        xhr.send(JSON.stringify({ storageLimit, retentionLimit }));
      },

      expandDb() {
        this.sizeSum = 0;
        Object.keys(this.db).forEach(sid => {
          const bucketSum = {
            firstExpire: Number.MAX_SAFE_INTEGER,
            lastDownload: 0,
            created: Number.MAX_SAFE_INTEGER,
            password: false,
            size: 0
          };
          this.db[sid].forEach(file => {
            bucketSum.size += file.size;
            if(file.metadata._password) {
              bucketSum.password = true;
            }
            if(+file.metadata.createdAt < bucketSum.created) {
              bucketSum.created = +file.metadata.createdAt;
            }
            if(file.metadata.lastDownload && +file.metadata.lastDownload > bucketSum.lastDownload) {
              bucketSum.lastDownload = +file.metadata.lastDownload;
            }
            if(file.metadata.retention === 'one-time') {
              bucketSum.firstExpire = 'one-time';
              file.expireDate = file.metadata.retention;
            }
            else {
              file.expireDate = +file.metadata.createdAt + (+file.metadata.retention * 1000);
              if(bucketSum.firstExpire > file.expireDate) bucketSum.firstExpire = file.expireDate;
            }
          });
          this.sizeSum += bucketSum.size;
          this.$set(this.sum, sid, bucketSum);
        });
      },

      humanFileSize(fileSizeInBytes) {
        let i = -1;
        const byteUnits = [' kB', ' MB', ' GB', ' TB', 'PB', 'EB', 'ZB', 'YB'];
        do {
          fileSizeInBytes = fileSizeInBytes / 1024;
          i++;
        } while(fileSizeInBytes > 1024);
        return Math.max(fileSizeInBytes, 0.00).toFixed(2) + byteUnits[i];
      },

      formatQuotaBytes(bytes) {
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

    },


  }
</script>

<style>
  .bucket {
    cursor: pointer;
  }
  .quota-admin-panel {
    margin-bottom: 20px;
  }
  .table-quota th,
  .table-quota td {
    vertical-align: middle;
  }
  .table-quota .quota-input-cell {
    width: 150px;
    min-width: 120px;
  }
  .table-quota .quota-user {
    max-width: 180px;
    overflow-wrap: anywhere;
    font-weight: 600;
  }
  .expanded {
    background: #fafafa;
  }
  .expanded .bucket td {
    font-weight: bold;
  }
  tfoot {
    font-weight: bold;
  }
</style>
