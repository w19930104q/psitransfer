<template lang="pug">
  .upload-app#uploadApp
    a.btn.btn-sm.btn-info.btn-new-session(
      v-if='user',
      @click='newSession()',
      @keydown.enter.prevent='newSession()',
      @keydown.space.prevent='newSession()',
      :title='$root.lang.newUpload',
      tabindex="-1",
      role="button"
    )
      icon.fa-fw(name="cloud-upload-alt")
      span.hidden-xs  {{ $root.lang.newUpload }}
    .alert.alert-danger(v-show="error")
      strong
        icon.fa-fw(name="exclamation-triangle")
        |  {{ error }}
    form.well.upload-accountLogin(v-if='showAccountLogin', @submit.prevent='loginAccount()')
      h3 账号登录
      p.text-muted 上传需要登录；上传的文件会归属当前账号，默认仅你和管理员可下载。
      .form-group
        label(for='accountUsername') 用户名
        input#accountUsername.form-control(type='text', v-model='accountUsername', autocomplete='username', autofocus)
      .form-group
        label(for='accountPassword') 密码
        input#accountPassword.form-control(type='password', v-model='accountPassword', autocomplete='current-password')
      p.text-danger(v-show='accountError')
        strong {{ accountError }}
      button.uploadPass.btn.btn-primary(:disabled='!accountUsername || !accountPassword', type="submit")
        icon.fa-fw(name="sign-in-alt")
        |  登录
      a.btn.btn-link(:href='consoleUrl') 打开账号控制台
    div.well(v-else-if='!authChecked')
      | 正在检查登录状态…
    div(v-else-if="$root.configFetched")
      .well.account-bar(v-if='user')
        <span>已登录：<strong>{{ user.displayName || user.username }}</strong>
          <span class="badge" :class="user.role === 'admin' ? 'badge-admin' : 'badge-user'">{{ user.role === 'admin' ? '管理员' : '用户' }}</span>
        </span>
        a.btn.btn-sm.btn-secondary(:href='consoleUrl') 控制台 / 分享管理
        button.btn.btn-sm.btn-default(type='button', @click='logoutAccount()') 退出
      .well(v-show="state === 'uploaded'")
        .pull-right.btn-group.upload-success-btns
          a.btn.btn-primary(
            v-if='user',
            @click.prevent='createBucketShare()',
            :disabled='sharing',
            href='#',
            title='创建整个文件组的受控分享链接',
            tabindex='0',
            role='button'
          )
            icon.fa-fw(name="link")
            |  {{ sharing ? '创建中…' : '受控分享' }}
          a.btn.btn-primary(
            v-if="!disableQrCode",
            @click.prevent="showQrCode",
            @keydown.enter.prevent="showQrCode",
            @keydown.space.prevent="showQrCode",
            href="#",
            :title="$root.lang.showQrCode",
            tabindex="0",
            role="button"
          )
            icon.fa-fw(name="qrcode")
            | QR-Code
          a.btn.btn-primary(
            :href="mailLnk",
            :title="$root.lang.sendViaMail",
            tabindex="0"
          )
            icon.fa-fw(name="envelope")
            |  {{ $root.lang.email }}
          clipboard.btn.btn-primary(
            :value='shareUrl',
            :title="$root.lang.copyToClipboard",
            tabindex="0"
          )
        h3.text-success
          icon.fa-fw(name="check")
          |  {{ $root.lang.uploadCompleted }}
        div.share-link
          span.title {{ $root.lang.downloadLink }}:
          |
          a(:href='shareUrl') {{ shareUrl }}
        div.share-link(v-if='controlledShareUrl')
          span.title 受控链接:
          |
          a(:href='controlledShareUrl', target='_blank' rel='noopener') {{ controlledShareUrl }}
          clipboard.btn.btn-primary(
            :value='controlledShareUrl',
            :title="$root.lang.copyToClipboard",
            tabindex="0"
          )
            icon.fa-fw(name="copy")
            | 复制
      .row.overall-process(v-show="state === 'uploading'")
        .col-xs-12
          icon.pull-left(name="spinner", scale="2", spin="", style="margin-right: 10px")
          .progress
            .progress-bar.progress-bar-success.progress-bar-striped.active(:style="{width: percentUploaded+'%'}")
              span(v-show='percentUploaded>8') {{ percentUploaded }}%
              span(v-show='percentUploaded>15' style="margin-left: 10px") ({{ humanFileSize(bytesUploaded) }} / {{ humanFileSize(bucketSize) }})
      .row
        .col-sm-7
          files
        .col-sm-5
          settings
          .text-right(v-show='showUploadBtn')
            button#uploadBtn.btn.btn-lg.btn-success(@click="$store.dispatch('upload/upload')")
              icon.fa-fw(name="upload")
              |  {{ $root.lang.upload }}
          .text-right(v-show="state === 'uploadError'")
            button#uploadRetryBtn.btn.btn-lg.btn-success(@click="$store.dispatch('upload/upload')")
              icon.fa-fw(name="upload")
              |  {{ $root.lang.retry }}
</template>

<script type="text/babel">
  import { Encoder, Byte } from "@nuintun/qrcode";
  import { mapState, mapGetters } from 'vuex';

  import Settings from './Upload/Settings.vue';
  import Files from './Upload/Files.vue';
  import Clipboard from './common/Clipboard.vue'
  import 'vue-awesome/icons/cloud-upload-alt';
  import 'vue-awesome/icons/upload';
  import 'vue-awesome/icons/check';
  import 'vue-awesome/icons/spinner';
  import 'vue-awesome/icons/envelope';
  import 'vue-awesome/icons/qrcode';
  import 'vue-awesome/icons/exclamation-triangle';
  import 'vue-awesome/icons/sign-in-alt';
  import 'vue-awesome/icons/link';
  import 'vue-awesome/icons/copy';
  import { humanFileSize } from "./Upload/store/upload";
  import {
    getToken,
    clearToken,
    fetchMe,
    login as loginAccountApi,
    logout as logoutAccountApi,
    consoleUrl as getConsoleUrl,
    createShare,
  } from './common/auth';


  export default {
    name: 'Upload',
    components: {
      Settings,
      Files,
      Clipboard,
    },

    data() {
      return {
        accountUsername: '',
        accountPassword: '',
        accountError: '',
        user: null,
        authChecked: false,
        controlledShareUrl: '',
        sharing: false,
      }
    },

    computed: {
      ...mapState(['state']),
      ...mapState('config', ['uploadPassRequired', 'uploadPass', 'requireBucketPassword', 'disableQrCode']),
      ...mapState('upload', ['sid', 'files', 'password']),
      ...mapGetters(['error', 'disabled']),
      ...mapGetters('upload', ['percentUploaded', 'shareUrl', 'bucketSize', 'bytesUploaded']),
      consoleUrl() {
        return getConsoleUrl();
      },
      mailLnk: function() {
        return this.$store.state.config
          && this.$store.state.config.mailTemplate
          && this.$store.state.config.mailTemplate.replace('%%URL%%', this.shareUrl);
      },
      showAccountLogin() {
        return this.authChecked && !this.user;
      },
      showUploadBtn() {
        return this.files.length
          && !this.disabled
          && !this.files.some(file => file.error)
          && (this.requireBucketPassword && this.password || !this.requireBucketPassword)
      }
    },

    watch: {
      state: function(val) {
        if (val === 'uploaded' || val === 'uploadError') {
          const el = document.getElementById('uploadApp');
          if (!el || !el.scrollIntoView) return;
          el.scrollIntoView(true);
        }
      }
    },
    async created() {
      await this.checkAuth();
    },

    methods: {
      newSession() {
        if (!confirm(this.$root.lang.createNewUploadSession)) return;
        document.location.reload();
      },
      async checkAuth() {
        if (!getToken()) {
          this.authChecked = true;
          return;
        }
        try {
          const data = await fetchMe();
          this.user = data.user;
        } catch (e) {
          clearToken();
          this.user = null;
        } finally {
          this.authChecked = true;
        }
      },
      async loginAccount() {
        this.accountError = '';
        try {
          const data = await loginAccountApi(this.accountUsername.trim(), this.accountPassword);
          this.user = data.user;
          this.accountPassword = '';
        } catch (e) {
          this.accountError = e.status === 429
            ? '登录失败次数过多，账号已临时锁定，请稍后再试。'
            : (e.message || '登录失败');
        }
      },
      async logoutAccount() {
        await logoutAccountApi();
        clearToken();
        this.user = null;
        this.controlledShareUrl = '';
      },
      async createBucketShare() {
        const uploadedFile = this.$store.state.upload.files.find(file => file._uploadUrl);
        if (!uploadedFile?._uploadUrl) return;
        const absolute = uploadedFile._uploadUrl.startsWith('http')
          ? uploadedFile._uploadUrl
          : new URL(uploadedFile._uploadUrl, window.location.href).href;
        const fid = decodeURIComponent(new URL(absolute).pathname.split('/').pop());
        this.sharing = true;
        try {
          const data = await createShare(fid, { scope: 'bucket', ttlSeconds: 604800 });
          this.controlledShareUrl = data.url;
        } catch (e) {
          alert(e.message || '创建受控链接失败');
        } finally {
          this.sharing = false;
        }
      },
      showQrCode() {
        const qrcode = new Encoder({level: 'H'}).encode(new Byte(this.shareUrl));
        const imgSrc = qrcode.toDataURL(7, 10);
        const data = imgSrc.substr(imgSrc.indexOf(',') + 1);
        const byteCharacters = atob(data);
        const byteNumbers = new Array(byteCharacters.length);
        for (let i = 0; i < byteCharacters.length; i++) {
          byteNumbers[i] = byteCharacters.charCodeAt(i);
        }
        const byteArray = new Uint8Array(byteNumbers);
        const file = new Blob([byteArray], { type: 'image/gif;base64' });
        window.open(URL.createObjectURL(file));
      },
      humanFileSize
    }

  }
</script>

<style>
  @media all and (max-width: 500px) {
    .well {
      padding: 19px 8px;
    }
    .upload-success-btns {
      width: 100%;
      margin-bottom: 10px;
    }

    .upload-success-btns .btn {
      padding: 7px 5px;
      font-size: 12px;
    }
  }
</style>
