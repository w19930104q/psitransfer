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
      .panel.panel-default.batch-panel
        .panel-heading
          strong 批量清理
          span.text-muted.batch-help 按上传时间和文件大小筛选；执行前会显示影响数量
        .panel-body
          .batch-filters
            .form-group.batch-filter-group
              label(for='batchCreatedFrom') 上传时间从
              input#batchCreatedFrom.form-control(type='datetime-local', v-model='filters.createdFrom')
            .form-group.batch-filter-group
              label(for='batchCreatedTo') 到
              input#batchCreatedTo.form-control(type='datetime-local', v-model='filters.createdTo')
            .form-group.batch-filter-group
              label(for='batchMinSize') 最小大小
              .input-group.batch-size-group
                input#batchMinSize.form-control(type='number', min='0', step='1', placeholder='0', v-model.number='filters.minSize')
                select.form-control.batch-unit(v-model='filters.sizeUnit')
                  option(value='B') B
                  option(value='KB') KB
                  option(value='MB') MB
                  option(value='GB') GB
            .form-group.batch-filter-group
              label(for='batchMaxSize') 最大大小
              .input-group.batch-size-group
                input#batchMaxSize.form-control(type='number', min='0', step='1', placeholder='不限', v-model.number='filters.maxSize')
                select.form-control.batch-unit(v-model='filters.sizeUnit')
                  option(value='B') B
                  option(value='KB') KB
                  option(value='MB') MB
                  option(value='GB') GB
            .form-group.batch-filter-group.batch-check-group
              label
                input(type='checkbox', v-model='filters.expiredOnly')
                | 仅已过期
            button.btn.btn-default(type='button', @click='refreshPreview()') 刷新影响数量

          .batch-summary(:class='previewError ? "alert alert-danger" : "alert alert-info"')
            span 影响数量：
              strong {{ previewCount }}
              | 个文件
            span.batch-summary-size 总大小：{{ humanFileSize(previewTotalSize) }}
            span.text-muted.batch-server-preview(v-if='preview') 服务端预览：{{ preview.count }} 个
            span(v-if='previewLoading') 正在统计…
            span.text-danger(v-if='previewError') {{ previewError }}
            span.text-danger(v-if='batchMessage') {{ batchMessage }}

          .batch-actions
            select.form-control.batch-extend-select(v-model.number='extendSeconds')
              option(v-for='option in extendOptions', :key='option.seconds', :value='option.seconds') {{ option.label }}
            button.btn.btn-warning(type='button', :disabled='batchBusy || previewCount === 0', @click='runBatch("extend", "filter")')
              | 批量延长筛选结果（{{ previewCount }}）
            button.btn.btn-danger(type='button', :disabled='batchBusy || previewCount === 0', @click='runBatch("delete", "filter")')
              | 批量删除筛选结果（{{ previewCount }}）
            span.batch-selected-actions(v-if='selectedCount > 0')
              button.btn.btn-xs.btn-warning(type='button', :disabled='batchBusy', @click='runBatch("extend", "selected")')
                | 延长所选（{{ selectedCount }}）
              button.btn.btn-xs.btn-danger(type='button', :disabled='batchBusy', @click='runBatch("delete", "selected")')
                | 删除所选（{{ selectedCount }}）

          .batch-table-wrap
            table.table.table-condensed.table-hover.batch-table
              thead
                tr
                  th.batch-check-col
                    input(type='checkbox', :checked='allFilteredSelected', @change='toggleAll($event)', aria-label='选择全部筛选结果')
                  th 文件
                  th SID
                  th 上传时间
                  th.text-right 大小
                  th 到期时间
              tbody
                tr(v-for='row in visibleFiles', :key='row.fid')
                  td.batch-check-col
                    input(type='checkbox', :checked='!!selected[row.fid]', @change='toggleRow(row)', :aria-label='`选择 ${row.name}`')
                  td {{ row.name }}
                  td {{ row.sid }}
                  td {{ row.createdAt | date }}
                  td.text-right {{ humanFileSize(row.size) }}
                  td {{ row.expiresAt | date }}
            p.text-muted.batch-more(v-if='filteredFiles.length > batchSampleLimit')
              | 列表只展示前 {{ batchSampleLimit }} 行；批量操作作用于全部 {{ filteredFiles.length }} 个筛选结果。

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
        filters: {
          createdFrom: '',
          createdTo: '',
          minSize: '',
          maxSize: '',
          sizeUnit: 'MB',
          expiredOnly: false
        },
        selected: {},
        preview: null,
        previewLoading: false,
        previewError: '',
        batchBusy: false,
        batchMessage: '',
        previewTimer: null,
        batchSampleLimit: 100,
        extendSeconds: 86400,
        extendOptions: [
          { seconds: 3600, label: '延长 1 小时' },
          { seconds: 86400, label: '延长 1 天' },
          { seconds: 259200, label: '延长 3 天' },
          { seconds: 604800, label: '延长 1 周' },
          { seconds: 2592000, label: '延长 30 天' },
          { seconds: 4838400, label: '延长 8 周' }
        ]
      }
    },
    computed: {
      allFiles() {
        const rows = [];
        Object.keys(this.db).forEach(sid => {
          (this.db[sid] || []).forEach(file => rows.push(this.fileRow(sid, file)));
        });
        return rows;
      },
      filteredFiles() {
        const filter = this.clientFilter();
        return this.allFiles
          .filter(row => this.rowMatches(row, filter))
          .sort((a, b) => b.createdAt - a.createdAt || a.fid.localeCompare(b.fid));
      },
      visibleFiles() {
        return this.filteredFiles.slice(0, this.batchSampleLimit);
      },
      selectedRows() {
        return this.allFiles.filter(row => this.selected[row.fid]);
      },
      selectedCount() {
        return this.selectedRows.length;
      },
      allFilteredSelected() {
        return this.filteredFiles.length > 0
          && this.filteredFiles.every(row => this.selected[row.fid]);
      },
      previewCount() {
        return this.filteredFiles.length;
      },
      previewTotalSize() {
        return this.filteredFiles.reduce((sum, row) => sum + row.size, 0);
      },
      extendLabel() {
        const option = this.extendOptions.find(item => item.seconds === this.extendSeconds);
        return option ? option.label.replace('延长 ', '') : `${this.extendSeconds} 秒`;
      }
    },
    watch: {
      filters: {
        deep: true,
        handler() {
          if (this.loggedIn) this.schedulePreview();
        }
      }
    },

    methods: {
      fileRow(sid, file) {
        const metadata = file.metadata || {};
        let expiresAt;
        if (Number.isFinite(+metadata.expiresAt) && +metadata.expiresAt > 0) {
          expiresAt = +metadata.expiresAt;
        } else if (metadata.retention === 'one-time') {
          expiresAt = metadata.retention;
        } else {
          expiresAt = +metadata.createdAt + (+metadata.retention * 1000);
        }
        return {
          fid: `${sid}++${file.key}`,
          sid,
          key: file.key,
          name: metadata.name || file.key,
          size: +file.size || +metadata.uploadLength || 0,
          createdAt: +metadata.createdAt || 0,
          expiresAt
        };
      },
      sizeMultiplier() {
        return { B: 1, KB: 1024, MB: 1024 * 1024, GB: 1024 * 1024 * 1024 }[this.filters.sizeUnit] || 1;
      },
      clientFilter() {
        const filter = {};
        if (this.filters.createdFrom) {
          filter.createdAfter = new Date(this.filters.createdFrom).getTime();
        }
        if (this.filters.createdTo) {
          filter.createdBefore = new Date(this.filters.createdTo).getTime() + 60000 - 1;
        }
        if (this.filters.minSize !== '' && Number.isFinite(Number(this.filters.minSize))) {
          filter.minSize = Number(this.filters.minSize) * this.sizeMultiplier();
        }
        if (this.filters.maxSize !== '' && Number.isFinite(Number(this.filters.maxSize))) {
          filter.maxSize = Number(this.filters.maxSize) * this.sizeMultiplier();
        }
        if (this.filters.expiredOnly) filter.expiredOnly = true;
        return filter;
      },
      rowMatches(row, filter) {
        const now = Date.now();
        if (filter.createdAfter !== undefined && row.createdAt < filter.createdAfter) return false;
        if (filter.createdBefore !== undefined && row.createdAt > filter.createdBefore) return false;
        if (filter.minSize !== undefined && row.size < filter.minSize) return false;
        if (filter.maxSize !== undefined && row.size > filter.maxSize) return false;
        if (filter.expiredOnly && typeof row.expiresAt === 'number' && row.expiresAt > now) return false;
        return true;
      },
      filterPayload() {
        return this.clientFilter();
      },
      schedulePreview() {
        if (this.previewTimer) clearTimeout(this.previewTimer);
        this.previewTimer = setTimeout(() => this.refreshPreview(), 300);
      },
      sendAdminRequest(method, path, body, onDone) {
        const xhr = new XMLHttpRequest();
        xhr.open(method, path);
        xhr.setRequestHeader('x-passwd', this.password);
        if (body !== undefined) xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.onload = () => {
          let data = null;
          try { data = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch (e) { data = null; }
          onDone(xhr.status, data, xhr.responseText);
        };
        xhr.onerror = () => onDone(0, null, 'Network error');
        xhr.send(body === undefined ? undefined : JSON.stringify(body));
        return xhr;
      },
      refreshPreview() {
        if (!this.loggedIn || !this.password) return;
        this.previewLoading = true;
        this.previewError = '';
        this.sendAdminRequest('POST', 'admin/batch/preview', { filter: this.filterPayload() }, (status, data, text) => {
          this.previewLoading = false;
          if (status === 200 && data) {
            this.preview = data;
          } else {
            this.preview = null;
            this.previewError = data && data.error ? data.error : `${status} ${text}`;
          }
        });
      },
      toggleRow(row) {
        this.$set(this.selected, row.fid, !this.selected[row.fid]);
      },
      toggleAll(event) {
        const next = { ...this.selected };
        this.filteredFiles.forEach(row => {
          if (event.target.checked) next[row.fid] = true;
          else delete next[row.fid];
        });
        this.selected = next;
      },
      batchBody(scope) {
        if (scope === 'selected') {
          return {
            targets: this.selectedRows.map(row => ({ sid: row.sid, key: row.key }))
          };
        }
        return { filter: this.filterPayload() };
      },
      runBatch(action, scope) {
        if (this.batchBusy) return;
        const count = scope === 'selected' ? this.selectedCount : this.previewCount;
        if (!count) {
          this.error = '没有符合条件的文件';
          return;
        }

        if (action === 'delete') {
          const confirmed = window.confirm(
            `确认删除 ${count} 个文件吗？\n\n删除期间仍在进行的下载会被明确取消或中断；已完成的下载不受影响。此操作不可恢复。`
          );
          if (!confirmed) return;
        } else {
          const confirmed = window.confirm(`确认为 ${count} 个文件延长保留时间 ${this.extendLabel} 吗？`);
          if (!confirmed) return;
        }

        this.batchBusy = true;
        this.error = '';
        this.batchMessage = '';
        const body = this.batchBody(scope);
        if (action === 'extend') body.extendSeconds = this.extendSeconds;
        const path = action === 'delete' ? 'admin/batch/delete' : 'admin/batch/extend';

        this.sendAdminRequest('POST', path, body, (status, data, text) => {
          this.batchBusy = false;
          if (status !== 200 || !data || data.ok === false) {
            this.error = data && data.error ? data.error : `${status} ${text}`;
            return;
          }
          this.selected = {};
          this.preview = null;
          if (action === 'delete') {
            const failed = data.failed ? data.failed.length : 0;
            this.batchMessage = `已删除 ${data.deleted || 0} 个文件；失败 ${failed} 个；耗时 ${data.durationMs || 0} ms；取消进行中的下载 ${data.canceledDownloads || 0} 个。`;
          } else {
            const failed = data.failed ? data.failed.length : 0;
            this.batchMessage = `已延长 ${data.updated || 0} 个文件的保留时间；失败 ${failed} 个。`;
          }
          if (data.failed && data.failed.length) {
            this.error = data.failed.slice(0, 5).map(item => `${item.sid}++${item.key}: ${item.error}`).join('；');
          }
          this.login();
          this.refreshPreview();
        });
      },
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
              this.refreshPreview();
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
              if (Number.isFinite(+file.metadata.expiresAt) && +file.metadata.expiresAt > 0) {
                file.expireDate = +file.metadata.expiresAt;
              } else {
                const baseAt = Number(file.metadata.retentionBaseAt);
                const base = Number.isFinite(baseAt) && baseAt > 0 ? baseAt : +file.metadata.createdAt;
                file.expireDate = base + (+file.metadata.retention * 1000);
              }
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

    },


  }
</script>

<style>
  .bucket {
    cursor: pointer;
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
  .batch-panel {
    margin-bottom: 20px;
  }
  .batch-help {
    margin-left: 10px;
    font-weight: normal;
  }
  .batch-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: 10px;
  }
  .batch-filter-group {
    margin-bottom: 0;
    min-width: 150px;
  }
  .batch-filter-group label {
    display: block;
    font-weight: 600;
  }
  .batch-size-group {
    display: flex;
  }
  .batch-size-group .batch-unit {
    width: 72px;
    border-left: 0;
  }
  .batch-check-group {
    padding-bottom: 8px;
  }
  .batch-summary {
    margin-top: 12px;
    margin-bottom: 12px;
    padding: 10px 12px;
  }
  .batch-summary strong {
    font-size: 18px;
  }
  .batch-summary-size {
    margin-left: 18px;
  }
  .batch-server-preview {
    margin-left: 12px;
  }
  .batch-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
  }
  .batch-extend-select {
    width: auto;
  }
  .batch-selected-actions {
    display: inline-flex;
    gap: 6px;
    align-items: center;
  }
  .batch-table-wrap {
    max-height: 420px;
    overflow: auto;
    border: 1px solid #e5e5e5;
  }
  .batch-table {
    margin-bottom: 0;
  }
  .batch-check-col {
    width: 32px;
    text-align: center;
  }
  .batch-more {
    padding: 8px 10px;
    margin: 0;
    background: #fafafa;
  }
</style>
