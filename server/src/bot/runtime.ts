import crypto from 'node:crypto';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  type AutocompleteInteraction,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  type MessageReaction,
  type PartialMessageReaction,
  type PartialUser,
  Partials,
  PermissionFlagsBits,
  REST,
  Routes,
  type User,
} from 'discord.js';
import type { OriginalFile } from '../archive/types.js';
import {
  CATEGORIES,
  type Category,
  COLOR_FAMILIES,
  type ColorFamily,
  isCategory,
  isColorFamily,
  isPopularPeriod,
  isTagGroup,
  parseTagList,
  POPULAR_PERIODS,
  TAG_GROUP_KEYS,
  TAG_GROUPS,
  type TagGroup,
  tagGroupOf,
} from '../constants.js';
import { reactionPointsText } from '../config.js';
import type { AppContext, BotBridge } from '../context.js';
import { auditRepo } from '../repos/audit.js';
import { usersRepo } from '../repos/users.js';
import type { SearchOptions } from '../repos/references.js';
import { type CreateReferenceInput, DuplicateError } from '../services/references.js';
import type { Reference } from '../types.js';
import { sha256 } from '../util/crypto.js';
import { UserError } from '../util/errors.js';
import { logger } from '../util/log.js';
import { TtlMap } from '../util/ttl-map.js';
import { DiscordArchive } from './archive.js';
import { commandsJson } from './commands/definitions.js';
import { HighlightScheduler } from './highlight.js';
import { TierRoleSync } from './tier-roles.js';
import { DiscordResourceStore } from './resource-store.js';
import type { ReportNotice } from '../services/reports.js';
import type { ShowcaseRequest } from '../services/showcase.js';
import { fmtMb, type Psd } from '../services/psd.js';
import type { UserInfo } from '../types.js';
import { RESOURCE_KINDS, type ResourceKind } from '../services/resources.js';
import { TIERS, tierInfo } from '../tiers.js';
import { DiscordImportSource } from './import-source.js';
import { BRAND_COLOR, previewMedia, withUpdatedReactionCounts } from './ui/card.js';
import { actorOf, ephemeralFlag, replyError, userInfo } from './util.js';
import { Viewer } from './viewer.js';

const log = logger('bot');

interface PendingUpload {
  input: CreateReferenceInput;
  userId: string;
}

export class BotRuntime implements BotBridge {
  readonly client: Client;
  readonly archive: DiscordArchive;
  readonly importSource: DiscordImportSource;
  readonly resourceStore: DiscordResourceStore;
  readonly viewer: Viewer;
  private pendingUploads = new TtlMap<string, PendingUpload>(10 * 60_000, 200);
  private highlight: HighlightScheduler;
  readonly tiers: TierRoleSync;
  private tagCache: { at: number; names: Record<TagGroup, string[]> } | null = null;

  constructor(private readonly ctx: AppContext) {
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessageReactions],
      partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User],
      allowedMentions: { parse: [] },
    });
    this.archive = new DiscordArchive(this.client, ctx.config, (ref) => ctx.refs.siteUrl(ref));
    this.importSource = new DiscordImportSource(this.client, ctx.config);
    this.resourceStore = new DiscordResourceStore(this.client, ctx.config, (res) => ctx.resources.siteUrl(res));
    this.viewer = new Viewer(ctx.refs, ctx.config.reactionEmojis);
    this.highlight = new HighlightScheduler(this);
    this.tiers = new TierRoleSync(this);
  }

  get refs() {
    return this.ctx.refs;
  }
  get community() {
    return this.ctx.community;
  }
  get config() {
    return this.ctx.config;
  }
  get ctxDb() {
    return this.ctx.db;
  }

  // ── 시작 ────────────────────────────────────────────────

  async start(): Promise<void> {
    const ready = new Promise<void>((resolve) => {
      this.client.once(Events.ClientReady, async (c) => {
        log.info(`디스코드 봇 로그인: ${c.user.tag}`);
        await this.deployCommandsIfChanged().catch((err) => log.error('명령어 등록 실패', err));
        this.highlight.start();
        this.tiers.start();
        resolve();
      });
    });
    this.client.on(Events.InteractionCreate, (i) => {
      void this.onInteraction(i);
    });
    this.client.on(Events.MessageReactionAdd, (r, u) => void this.onReaction(r, u, true));
    this.client.on(Events.MessageReactionRemove, (r, u) => void this.onReaction(r, u, false));
    this.client.on(Events.Error, (err) => log.error('디스코드 클라이언트 오류', err));
    await this.client.login(this.config.discord.token);
    await ready;
  }

  async stop(): Promise<void> {
    this.highlight.stop();
    this.tiers.stop();
    await this.client.destroy();
  }

  /** 명령어 정의가 바뀌었을 때만 디스코드에 다시 등록 */
  private async deployCommandsIfChanged(): Promise<void> {
    const body = commandsJson();
    const guildId = this.config.discord.guildId;
    const hash = sha256(JSON.stringify({ body, guildId }));
    const prev = await this.community.kvGet<string>('commands:hash');
    if (prev === hash) return;
    const rest = new REST().setToken(this.config.discord.token!);
    const appId = this.client.application!.id;
    await rest.put(guildId ? Routes.applicationGuildCommands(appId, guildId) : Routes.applicationCommands(appId), { body });
    await this.community.kvSet('commands:hash', hash);
    log.info(`슬래시 명령어 ${body.length}개를 ${guildId ? '서버' : '전역'}에 등록했습니다.`);
  }

  // ── BotBridge ───────────────────────────────────────────

  isOnline(): boolean {
    return this.client.isReady();
  }

  inviteInfo() {
    const guild = this.config.discord.guildId ? this.client.guilds.cache.get(this.config.discord.guildId) : null;
    return { guildName: guild?.name ?? null, botName: this.client.user?.username ?? null };
  }

  selfUser(): UserInfo | null {
    const u = this.client.user;
    return u ? { id: u.id, username: u.username, displayName: u.globalName ?? u.username, avatarUrl: u.displayAvatarURL() } : null;
  }

  /** 관리자 채널(REPORT_CHANNEL_ID)에 짧은 알림 (자동 분류된 레퍼런스의 수정 제안 등) */
  async postAdminNotice(content: string): Promise<void> {
    const channelId = this.config.discord.reportChannelId;
    if (!channelId) {
      log.warn('REPORT_CHANNEL_ID 가 없어 관리자 알림을 보내지 않았습니다.');
      return;
    }
    const ch = await this.client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error('관리자 알림 채널에 메시지를 보낼 수 없습니다.');
    await ch.send({ content: content.slice(0, 1900), allowedMentions: { parse: [] } });
  }

  /** 신고를 관리자 전용 채널(REPORT_CHANNEL_ID)에 올림 */
  async postReport(notice: ReportNotice): Promise<void> {
    const channelId = this.config.discord.reportChannelId;
    if (!channelId) {
      log.warn(`신고 #${notice.report.id} — REPORT_CHANNEL_ID 가 없어 디스코드 알림을 보내지 않았습니다.`);
      return;
    }
    const ch = await this.client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error('신고 알림 채널에 메시지를 보낼 수 없습니다.');
    const { report, target } = notice;
    const embed = new EmbedBuilder()
      .setTitle(`🚨 신고 #${report.id} · ${target.title}`.slice(0, 256))
      .setURL(target.url)
      .setColor(0xff4d4d)
      .addFields(
        { name: '이유', value: report.reasonLabel, inline: true },
        { name: '신고한 사람', value: `<@${report.reporter.id}>`, inline: true },
        { name: '올린 사람', value: `<@${target.uploaderId}>`, inline: true },
        ...(report.note ? [{ name: '내용', value: report.note.slice(0, 1024), inline: false }] : []),
      )
      .setTimestamp(new Date(report.createdAt));
    if (target.imageUrl?.startsWith('https://')) embed.setThumbnail(target.imageUrl);
    await ch.send({
      embeds: [embed],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setURL(target.url).setLabel('신고된 항목 보기').setStyle(ButtonStyle.Link),
          new ButtonBuilder().setURL(notice.adminUrl).setLabel('신고 목록에서 처리').setStyle(ButtonStyle.Link),
        ),
      ],
      allowedMentions: { parse: [] },
    });
  }

  /** 쇼케이스 재생목록 요청을 관리자 채널(REPORT_CHANNEL_ID)에 올림. 버튼으로 바로 승인 / 거절 */
  async postShowcaseRequest(req: ShowcaseRequest, links: { playlistUrl: string; adminUrl: string }): Promise<void> {
    const channelId = this.config.discord.reportChannelId;
    if (!channelId) {
      log.warn(`쇼케이스 요청 #${req.id} — REPORT_CHANNEL_ID 가 없어 디스코드 알림을 보내지 않았습니다.`);
      return;
    }
    const ch = await this.client.channels.fetch(channelId);
    if (!ch?.isSendable()) throw new Error('관리자 알림 채널에 메시지를 보낼 수 없습니다.');
    await ch.send({
      embeds: [this.showcaseRequestEmbed(req, links.playlistUrl)],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`sc:approve:${req.id}`).setLabel('승인하고 가져오기').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`sc:reject:${req.id}`).setLabel('거절').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setURL(links.playlistUrl).setLabel('재생목록 보기').setStyle(ButtonStyle.Link),
          new ButtonBuilder().setURL(links.adminUrl).setLabel('사이트에서 처리').setStyle(ButtonStyle.Link),
        ),
      ],
      allowedMentions: { parse: [] },
    });
  }

  private showcaseRequestEmbed(req: ShowcaseRequest, playlistUrl: string, result?: string) {
    const embed = new EmbedBuilder()
      .setTitle(`📺 쇼케이스 재생목록 요청 #${req.id} · ${req.title ?? req.playlistId}`.slice(0, 256))
      .setURL(playlistUrl)
      .setColor(result ? 0x777777 : 0xff7a1a)
      .addFields(
        { name: '영상 수', value: `${req.itemCount ?? '?'}개 (최대 +${(req.itemCount ?? 0) * this.config.scoring.pointsPerShowcase}점)`, inline: true },
        { name: '채널', value: req.channelName ?? '-', inline: true },
        { name: '요청한 사람', value: `<@${req.requestedBy.id}>`, inline: true },
      )
      .setTimestamp(new Date(req.createdAt));
    if (result) embed.setDescription(result);
    return embed;
  }

  async notifyUser(userId: string, content: string): Promise<void> {
    const user = await this.client.users.fetch(userId);
    await user.send({ content, allowedMentions: { parse: [] } });
  }

  async sendOriginalDm(userId: string, ref: Reference, file: OriginalFile): Promise<void> {
    const user = await this.client.users.fetch(userId);
    try {
      await user.send({
        content: `📥 요청하신 원본입니다 — **#${ref.id} · ${ref.title}** (제작자: ${ref.creatorName})\n${this.refs.siteUrl(ref)}`,
        files: [new AttachmentBuilder(file.data, { name: this.refs.downloadFilename(ref, file) })],
      });
    } catch (err) {
      if ((err as { code?: number }).code === 50007) {
        throw new UserError('DM 을 보낼 수 없어요. 디스코드 설정 → 개인정보 보호에서 "서버 멤버가 보내는 DM 허용"을 켜주세요.', {
          status: 400,
          code: 'dm_closed',
        });
      }
      throw err;
    }
  }

  async syncReactionRemoval(ref: Reference, userId: string, emoji: string): Promise<void> {
    await this.archive.removeUserReaction(ref, userId, emoji).catch(() => undefined);
  }

  /** GFX References 디스코드 서버 멤버인지 (사이트에서 올리기 / 가져오기 권한) */
  async isGuildMember(userId: string): Promise<boolean> {
    const guildId = this.config.discord.guildId;
    if (!guildId || !this.client.isReady()) return false;
    const guild = await this.client.guilds.fetch(guildId);
    const member = await guild.members.fetch(userId).catch(() => null);
    return !!member;
  }

  async isGuildAdmin(userId: string): Promise<boolean> {
    const guildId = this.config.discord.guildId;
    if (!guildId || !this.client.isReady()) return false;
    const guild = await this.client.guilds.fetch(guildId);
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return false;
    if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
    return member.roles.cache.some((r) => this.config.discord.adminRoleIds.includes(r.id));
  }

  // ── PSD 공유 ────────────────────────────────────────────

  private async guildMember(userId: string) {
    const guildId = this.config.discord.guildId;
    if (!guildId || !this.client.isReady()) return null;
    const guild = await this.client.guilds.fetch(guildId);
    return guild.members.fetch(userId).catch(() => null);
  }

  /** 서버 멤버면 역할 ID 목록, 아니면 null */
  async memberRoleIds(userId: string): Promise<string[] | null> {
    const member = await this.guildMember(userId);
    return member ? [...member.roles.cache.keys()] : null;
  }

  async memberInfo(userId: string): Promise<UserInfo | null> {
    const member = await this.guildMember(userId);
    return member ? userInfo(member.user, member) : null;
  }

  /** 고를 수 있는 역할 (@everyone, 봇 역할 빼고 위에서부터) */
  async guildRoles(): Promise<{ id: string; name: string; color: number }[]> {
    const guildId = this.config.discord.guildId;
    if (!guildId || !this.client.isReady()) return [];
    const guild = await this.client.guilds.fetch(guildId);
    const roles = await guild.roles.fetch();
    return [...roles.values()]
      .filter((r) => r.id !== guild.id && !r.managed)
      .sort((a, b) => b.position - a.position)
      .map((r) => ({ id: r.id, name: r.name, color: r.color }));
  }

  async searchMembers(query: string): Promise<UserInfo[]> {
    const guildId = this.config.discord.guildId;
    if (!guildId || !this.client.isReady() || !query.trim()) return [];
    const guild = await this.client.guilds.fetch(guildId);
    const found = await guild.members.search({ query: query.trim().slice(0, 32), limit: 10 });
    return [...found.values()].filter((m) => !m.user.bot).map((m) => userInfo(m.user, m));
  }

  private psdRequestEmbed(psd: Psd, requester: UserInfo, note: string | null, siteUrl: string, result?: string) {
    const embed = new EmbedBuilder()
      .setTitle(`📦 PSD 받기 신청 · #${psd.id} ${psd.title}`.slice(0, 256))
      .setURL(siteUrl)
      .setColor(result ? 0x777777 : BRAND_COLOR)
      .addFields(
        { name: '신청한 사람', value: `<@${requester.id}> (${requester.displayName ?? requester.username})`, inline: true },
        { name: '파일', value: `${psd.fileName} · ${fmtMb(psd.fileSize)}`.slice(0, 1024), inline: true },
        ...(note ? [{ name: '남긴 말', value: note.slice(0, 1024), inline: false }] : []),
      )
      .setTimestamp(new Date());
    if (result) embed.setDescription(result);
    return embed;
  }

  /** 받기 신청을 올린 사람에게 DM 으로 (승인 / 거절 버튼) */
  async psdAccessRequest(psd: Psd, requester: UserInfo, note: string | null, siteUrl: string): Promise<void> {
    const owner = await this.client.users.fetch(psd.uploaderId);
    await owner.send({
      embeds: [this.psdRequestEmbed(psd, requester, note, siteUrl)],
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`psd:grant:${psd.id}:${requester.id}`).setLabel('승인').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`psd:deny:${psd.id}:${requester.id}`).setLabel('거절').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setURL(siteUrl).setLabel('사이트에서 보기').setStyle(ButtonStyle.Link),
        ),
      ],
      allowedMentions: { parse: [] },
    });
  }

  // ── 라우팅 ──────────────────────────────────────────────

  private async onInteraction(i: import('discord.js').Interaction): Promise<void> {
    try {
      if (i.isAutocomplete()) return await this.onAutocomplete(i);
      if (i.isChatInputCommand()) {
        void this.community.upsertUser(userInfo(i.user, i.member)).catch(() => undefined);
        return await this.onCommand(i);
      }
      if (i.isButton()) return await this.onButton(i);
    } catch (err) {
      if (i.isRepliable()) await replyError(i, err);
      else log.error('인터랙션 처리 실패', err);
    }
  }

  private async onCommand(i: ChatInputCommandInteraction): Promise<void> {
    switch (i.commandName) {
      case 'upload':
        return this.cmdUpload(i);
      case 'upload-asset':
        return this.cmdUploadResource(i, 'asset');
      case 'upload-plugin':
        return this.cmdUploadResource(i, 'plugin');
      case 'upload-texturepack':
        return this.cmdUploadResource(i, 'texturepack');
      case 'search':
        return this.cmdSearch(i);
      case 'random':
        return this.cmdRandom(i);
      case 'popular':
        return this.cmdPopular(i);
      case 'color':
        return this.cmdColor(i);
      case 'view':
        return this.cmdView(i);
      case 'edit':
        return this.cmdEdit(i);
      case 'delete':
        return this.cmdDelete(i);
      case 'leaderboard':
        return this.cmdLeaderboard(i);
      case 'profile':
        return this.cmdProfile(i);
      case 'tags':
        return this.cmdTags(i);
      case 'admin':
        return this.cmdAdmin(i);
      case 'link':
        return this.cmdLink(i);
      case 'help':
        return this.cmdHelp(i);
      default:
        await i.reply({ content: '알 수 없는 명령어입니다.', flags: MessageFlags.Ephemeral });
    }
  }

  // ── 업로드 ──────────────────────────────────────────────

  /** /업로드에셋 · /업로드플러그인 · /업로드텍스쳐팩 */
  private async cmdUploadResource(i: ChatInputCommandInteraction, kind: ResourceKind): Promise<void> {
    const allowed = this.config.discord.uploadChannelIds;
    if (allowed.length && !allowed.includes(i.channelId)) {
      throw new UserError(`업로드는 ${allowed.map((c) => `<#${c}>`).join(', ')} 채널에서만 할 수 있어요.`);
    }
    const att = i.options.getAttachment('file');
    const preview = i.options.getAttachment('preview');
    const link = i.options.getString('link');
    if (!att && !link) throw new UserError('`파일` 을 첨부하거나 `링크` 를 적어 주세요.');
    const max = this.config.upload.resourceMaxBytes;
    if (att && att.size > max) {
      throw new UserError(`파일이 너무 커요. 최대 ${Math.round(max / 1024 / 1024)}MB 까지 올릴 수 있어요. 더 크면 \`링크\` 옵션으로 올려 주세요.`);
    }
    if (preview?.contentType && !preview.contentType.startsWith('image/')) throw new UserError('`미리보기` 는 이미지여야 해요.');
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const download = async (a: NonNullable<typeof att>) => {
      const r = await fetch(a.url);
      if (!r.ok) throw new UserError('디스코드에서 파일을 받아오지 못했어요. 다시 시도해 주세요.');
      return { buffer: Buffer.from(await r.arrayBuffer()), filename: a.name, contentType: a.contentType ?? null };
    };
    const res = await this.ctx.resources.create({
      kind,
      title: i.options.getString('title'),
      description: i.options.getString('description'),
      creators: i.options.getString('creator'),
      tags: parseTagList(i.options.getString('tags')),
      file: att ? await download(att) : null,
      images: preview ? [await download(preview)] : [],
      youtube: i.options.getString('youtube'),
      linkUrl: link,
      uploader: userInfo(i.user, i.member),
    });
    const info = RESOURCE_KINDS[kind];
    const url = this.ctx.resources.siteUrl(res);
    const tagText = res.tags.length ? `\n태그: ${res.tags.map((t) => `\`${t}\``).join(' ')}` : '';
    const embed = new EmbedBuilder()
      .setTitle(`${info.emoji} ${info.label} #${res.id} · ${res.title}`.slice(0, 256))
      .setURL(url)
      .setColor(BRAND_COLOR)
      .setDescription(`올렸어요! +${this.config.scoring.pointsPerResource[kind]}점${tagText}`);
    await i.editReply({
      embeds: [embed],
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setURL(url).setLabel('사이트에서 보기').setStyle(ButtonStyle.Link))],
    });
  }

  private async cmdUpload(i: ChatInputCommandInteraction): Promise<void> {
    const allowed = this.config.discord.uploadChannelIds;
    if (allowed.length && !allowed.includes(i.channelId)) {
      throw new UserError(`업로드는 ${allowed.map((c) => `<#${c}>`).join(', ')} 채널에서만 할 수 있어요.`);
    }
    const att = i.options.getAttachment('image', true);
    if (att.contentType && !att.contentType.startsWith('image/')) throw new UserError('이미지 파일만 올릴 수 있어요.');
    if (att.size > this.config.upload.inputMaxBytes) {
      throw new UserError(`파일이 너무 커요. 최대 ${Math.round(this.config.upload.inputMaxBytes / 1024 / 1024)}MB 까지 올릴 수 있어요.`);
    }
    const category = i.options.getString('category', true);
    if (!isCategory(category)) throw new UserError('분류를 선택해 주세요.');
    if (CATEGORIES[category].requiresMapName && !i.options.getString('map')) {
      throw new UserError(`**${CATEGORIES[category].label}** 는 \`맵이름\` 옵션이 필요해요.`);
    }
    // 태그는 이미지 다운로드 전에 먼저 확인 (오타 시 빠르게 안내)
    const tags = parseTagList(i.options.getString('tags'));
    await this.refs.resolveTags(tags, tagGroupOf(category));

    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const res = await fetch(att.url);
    if (!res.ok) throw new UserError('디스코드에서 이미지를 받아오지 못했어요. 다시 시도해 주세요.');
    const buffer = Buffer.from(await res.arrayBuffer());

    const creatorUser = i.options.getUser('creator_user');
    let creatorName = i.options.getString('creator');
    if (!creatorName && creatorUser) {
      const member = await i.guild?.members.fetch(creatorUser.id).catch(() => null);
      creatorName = member?.displayName ?? creatorUser.globalName ?? creatorUser.username;
    }

    const input: CreateReferenceInput = {
      file: { buffer, filename: att.name, contentType: att.contentType },
      category,
      title: i.options.getString('title'),
      mapName: i.options.getString('map'),
      creatorName,
      creatorId: creatorUser?.id ?? null,
      tags,
      uploader: userInfo(i.user, i.member),
    };
    await this.finishUpload(i, input, false);
  }

  private async finishUpload(i: ChatInputCommandInteraction | ButtonInteraction, input: CreateReferenceInput, force: boolean) {
    try {
      const ref = await this.refs.create(input, { allowDuplicate: force });
      const score = await this.community.score(input.uploader.id);
      const rendered = await this.viewer.single(ref.id);
      await i.editReply({
        content:
          `✅ **#${ref.id}** 등록 완료! **+${this.config.scoring.pointsPerUpload}점** (현재 ${score?.score ?? 0}점 · ${score?.rank ?? '-'}위)` +
          (ref.compressedFrom
            ? `\n📦 파일이 ${Math.round(this.config.upload.maxBytes / 1024 / 1024)}MB 를 넘어서 화질을 최대한 지키며 줄였어요 (${(ref.compressedFrom / 1024 / 1024).toFixed(1)}MB → ${(ref.originalSize / 1024 / 1024).toFixed(1)}MB).`
            : ''),
        embeds: rendered.embeds,
        components: rendered.components,
        files: rendered.files,
      });
    } catch (err) {
      if (!(err instanceof DuplicateError)) throw err;
      const pid = crypto.randomBytes(6).toString('base64url');
      this.pendingUploads.set(pid, { input, userId: input.uploader.id });
      const list = err.matches
        .map((m) => `• **#${m.id}** ${m.title} — ${m.creatorName} (${CATEGORIES[m.category].label})`)
        .join('\n');
      const first = err.matches[0];
      const media = await previewMedia(this.refs, first);
      await i.editReply({
        content: `⚠️ 이미 비슷한 레퍼런스가 있어요!\n${list}\n\n그래도 올릴까요?`,
        embeds: [new EmbedBuilder().setTitle(`#${first.id} · ${first.title}`).setURL(this.refs.siteUrl(first)).setImage(media.imageUrl).setColor(0xffb020)],
        files: media.files,
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder().setCustomId(`up:force:${pid}`).setLabel('그래도 올리기').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`up:cancel:${pid}`).setLabel('취소').setStyle(ButtonStyle.Secondary),
          ),
        ],
      });
    }
  }

  // ── 검색 / 보기 ─────────────────────────────────────────

  private filtersFrom(i: ChatInputCommandInteraction): SearchOptions {
    const f: SearchOptions = {};
    const category = i.options.getString('category');
    if (isCategory(category)) f.category = category;
    const tags = parseTagList(i.options.getString('tags'));
    if (tags.length) f.tags = tags;
    const color = i.options.getString('color');
    if (isColorFamily(color)) f.color = color;
    const creator = i.options.getString('creator');
    if (creator) f.creator = creator;
    const query = i.options.getString('query');
    if (query) f.q = query;
    return f;
  }

  private describeFilters(f: SearchOptions): string {
    const parts: string[] = [];
    if (f.q) parts.push(`"${f.q}"`);
    if (f.category) parts.push(CATEGORIES[f.category].label);
    if (f.tags?.length) parts.push(f.tags.map((t) => `#${t}`).join(' '));
    if (f.color) parts.push(COLOR_FAMILIES[f.color].label);
    if (f.creator) parts.push(`제작자 ${f.creator}`);
    return parts.join(' · ');
  }

  private async openViewer(
    i: ChatInputCommandInteraction | ButtonInteraction,
    opts: { title: string; mode?: 'list' | 'random'; load: (offset: number) => Promise<import('../services/references.js').ListResult>; emptyText: string; isPublic?: boolean | null },
  ) {
    const session = this.viewer.create({ ownerId: i.user.id, title: opts.title, mode: opts.mode ?? 'list', emptyText: opts.emptyText, load: opts.load });
    if (!i.deferred && !i.replied) await i.deferReply({ flags: ephemeralFlag(opts.isPublic) });
    const msg = await this.viewer.render(session, 0);
    await i.editReply(msg);
  }

  private async cmdSearch(i: ChatInputCommandInteraction) {
    const f = this.filtersFrom(i);
    const sort = i.options.getString('sort') ?? (f.color ? 'color' : 'newest');
    const seed = crypto.randomBytes(6).toString('hex');
    const desc = this.describeFilters(f);
    await this.openViewer(i, {
      title: `🔎 ${desc || '전체'}`.slice(0, 80),
      isPublic: i.options.getBoolean('public'),
      emptyText: `🔎 ${desc ? `**${desc}** 에 맞는` : ''} 레퍼런스가 없어요.`,
      load: (offset) =>
        sort === 'popular'
          ? this.refs.popular({ ...f, period: 'all', limit: 1, offset })
          : this.refs.search({ ...f, sort: sort as SearchOptions['sort'], seed, limit: 1, offset }),
    });
  }

  private async cmdRandom(i: ChatInputCommandInteraction) {
    const f = this.filtersFrom(i);
    const desc = this.describeFilters(f);
    await this.openViewer(i, {
      title: `🎲 랜덤 레퍼런스${desc ? ` (${desc})` : ''}`.slice(0, 80),
      mode: 'random',
      isPublic: i.options.getBoolean('public'),
      emptyText: '🎲 조건에 맞는 레퍼런스가 없어요.',
      load: async () => {
        const r = await this.refs.random(f);
        return { items: r ? [r] : [], total: r ? 1 : 0 };
      },
    });
  }

  private async cmdPopular(i: ChatInputCommandInteraction) {
    const p = i.options.getString('period');
    const period = isPopularPeriod(p) ? p : 'week';
    const category = i.options.getString('category');
    const cat = isCategory(category) ? category : undefined;
    const label = `${POPULAR_PERIODS[period].label}${cat ? ` ${CATEGORIES[cat].label}` : ''}`;
    await this.openViewer(i, {
      title: `🏆 ${label} 인기`,
      isPublic: i.options.getBoolean('public'),
      emptyText: `🏆 ${label} 반응을 받은 레퍼런스가 아직 없어요. ${this.config.reactionEmojis.join(' ')} 반응을 눌러주세요!`,
      load: (offset) => this.refs.popular({ category: cat, period, limit: 1, offset }),
    });
  }

  private async cmdColor(i: ChatInputCommandInteraction) {
    const sub = i.options.getSubcommand();
    const category = i.options.getString('category');
    const cat: Category | undefined = isCategory(category) ? category : undefined;
    const isPublic = i.options.getBoolean('public');
    if (sub === 'family') {
      const color = i.options.getString('color', true) as ColorFamily;
      const label = COLOR_FAMILIES[color].label;
      return this.openViewer(i, {
        title: `🎨 ${label}`,
        isPublic,
        emptyText: `🎨 ${label} 계열 레퍼런스가 없어요.`,
        load: (offset) => this.refs.search({ color, category: cat, sort: 'color', limit: 1, offset }),
      });
    }
    if (sub === 'hex') {
      const code = i.options.getString('code', true);
      const hex = code.startsWith('#') ? code : `#${code}`;
      await this.refs.byHex(hex, { limit: 1 }); // 형식 검증
      return this.openViewer(i, {
        title: `🎨 ${hex}`,
        isPublic,
        emptyText: `🎨 ${hex} 와 비슷한 색이 들어간 레퍼런스가 없어요.`,
        load: (offset) => this.refs.byHex(hex, { category: cat, limit: 1, offset }),
      });
    }
    const id = i.options.getInteger('id', true);
    await this.refs.require(id);
    return this.openViewer(i, {
      title: `🎨 #${id} 와 비슷한 색감`,
      isPublic,
      emptyText: `🎨 #${id} 와 색감이 비슷한 레퍼런스가 아직 없어요.`,
      load: (offset) => this.refs.similar(id, { category: cat, limit: 1, offset }),
    });
  }

  private async cmdView(i: ChatInputCommandInteraction) {
    const id = i.options.getInteger('id', true);
    await i.deferReply({ flags: ephemeralFlag(i.options.getBoolean('public')) });
    await i.editReply(await this.viewer.single(id));
  }

  // ── 수정 / 삭제 ─────────────────────────────────────────

  private async cmdEdit(i: ChatInputCommandInteraction) {
    const id = i.options.getInteger('id', true);
    const o = i.options;
    const patch: Parameters<typeof this.refs.update>[1] = {};
    if (o.getString('title') !== null) patch.title = o.getString('title');
    if (o.getString('map') !== null) patch.mapName = o.getString('map');
    if (o.getString('creator') !== null) patch.creatorName = o.getString('creator');
    const cu = o.getUser('creator_user');
    if (cu) {
      patch.creatorId = cu.id;
      if (patch.creatorName === undefined) patch.creatorName = cu.globalName ?? cu.username;
    }
    const category = o.getString('category');
    if (isCategory(category)) patch.category = category;
    const tags = o.getString('tags');
    if (tags !== null) patch.tags = tags.trim() === '-' ? [] : parseTagList(tags);
    if (o.getString('add_tags')) patch.addTags = parseTagList(o.getString('add_tags'));
    if (o.getString('remove_tags')) patch.removeTags = parseTagList(o.getString('remove_tags'));
    if (!Object.keys(patch).length) throw new UserError('바꿀 항목을 하나 이상 입력해 주세요.');

    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const ref = await this.refs.update(id, patch, actorOf(i, this.config));
    const rendered = await this.viewer.single(ref.id);
    await i.editReply({ ...rendered, content: `✏️ **#${ref.id}** 수정 완료` });
  }

  private async cmdDelete(i: ChatInputCommandInteraction) {
    const id = i.options.getInteger('id', true);
    const ref = await this.refs.require(id);
    if (!this.refs.canEdit(ref, actorOf(i, this.config))) throw new UserError('올린 사람이나 관리자만 삭제할 수 있어요.');
    await i.reply({
      content: `🗑️ **#${ref.id} · ${ref.title}** 을(를) 정말 삭제할까요? 원본과 미리보기, 받은 반응이 모두 지워지고 점수도 빠져요.`,
      flags: MessageFlags.Ephemeral,
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(`del:yes:${ref.id}`).setLabel('삭제').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`del:no:${ref.id}`).setLabel('취소').setStyle(ButtonStyle.Secondary),
        ),
      ],
    });
  }

  // ── 랭킹 / 프로필 / 태그 ────────────────────────────────

  private async leaderboardMessage(page: number) {
    const pageSize = 10;
    const { rows, total } = await this.community.leaderboard(page, pageSize);
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const medal = (rank: number) => (rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : `\`${String(rank).padStart(2)}\``);
    const lines = rows.map(
      (r) =>
        `${medal(r.rank)} ${tierInfo(r.tier).emoji} <@${r.userId}> — **${r.score.toLocaleString()}점** · 업로드 ${r.uploads} · 받은 반응 ${r.reactionsReceived}${
          r.adjustments ? ` · 보너스 ${r.adjustments > 0 ? '+' : ''}${r.adjustments}` : ''
        }`,
    );
    const embed = new EmbedBuilder()
      .setTitle('🏆 GFX References 기여 랭킹')
      .setColor(BRAND_COLOR)
      .setDescription(lines.join('\n') || '아직 레퍼런스를 올린 사람이 없어요. `/업로드` 로 첫 번째가 되어보세요!')
      .setFooter({
        text: `업로드 +${this.config.scoring.pointsPerUpload}점 · 받은 반응 ${reactionPointsText(this.config)} · ${page}/${pages} 페이지\n티어: ${TIERS.map((t) => `${t.emoji} ${t.label} ${t.rule}`).join(' · ')}`,
      });
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`lb:${page - 1}`).setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(page <= 1),
      new ButtonBuilder().setCustomId(`lb:${page + 1}`).setEmoji('▶️').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages),
      new ButtonBuilder().setURL(`${this.config.publicBaseUrl}/#/leaderboard`).setLabel('사이트에서 보기').setStyle(ButtonStyle.Link),
    );
    return { embeds: [embed], components: [row], allowedMentions: { parse: [] as never[] } };
  }

  private async cmdLeaderboard(i: ChatInputCommandInteraction) {
    await i.reply(await this.leaderboardMessage(i.options.getInteger('page') ?? 1));
  }

  private async cmdProfile(i: ChatInputCommandInteraction) {
    const target = i.options.getUser('user') ?? i.user;
    await i.deferReply();
    const member = await i.guild?.members.fetch(target.id).catch(() => null);
    await this.community.upsertUser(userInfo(target, member));
    const p = await this.community.profile(target.id);
    const s = p.score;
    const cats = Object.entries(CATEGORIES)
      .map(([k, v]) => `${v.emoji} ${v.label}: **${p.categories[k] ?? 0}**`)
      .join('\n');
    const embed = new EmbedBuilder()
      .setAuthor({ name: p.user.displayName ?? p.user.username, iconURL: p.user.avatarUrl ?? undefined })
      .setTitle(s ? `${s.score.toLocaleString()}점 · ${s.rank}위 · ${tierInfo(s.tier).emoji} ${tierInfo(s.tier).label}` : '아직 점수가 없어요')
      .setURL(`${this.config.publicBaseUrl}/#/user/${target.id}`)
      .setColor(BRAND_COLOR)
      .addFields(
        { name: '업로드', value: String(s?.uploads ?? 0), inline: true },
        { name: '받은 반응', value: String(s?.reactionsReceived ?? 0), inline: true },
        { name: '보너스', value: String(s?.adjustments ?? 0), inline: true },
        { name: '분류별', value: cats },
      );
    if (p.recent.length) {
      embed.addFields({
        name: '최근 올린 레퍼런스',
        value: p.recent
          .slice(0, 6)
          .map((r) => `[#${r.id} ${r.title}](${this.refs.siteUrl(r)})`)
          .join('\n')
          .slice(0, 1024),
      });
    }
    let files: AttachmentBuilder[] = [];
    const best = p.top[0] ?? p.recent[0];
    if (best) {
      const media = await previewMedia(this.refs, best);
      embed.setImage(media.imageUrl);
      files = media.files;
      if (p.top[0]) embed.setFooter({ text: `가장 인기 있는 레퍼런스: #${best.id} ${best.title} (반응 ${best.reactionTotal})` });
    }
    await i.editReply({ embeds: [embed], files });
  }

  private async cmdTags(i: ChatInputCommandInteraction) {
    const tags = await this.community.listTags();
    const section = (g: TagGroup) => {
      const list = tags.filter((t) => t.group === g);
      return [
        `**${TAG_GROUPS[g].label} 태그** (${list.length}개)`,
        list.map((t) => `\`${t.name}\` — ${t.description ?? ''} (${t.count})`).join('\n') || '태그가 없어요.',
      ].join('\n');
    };
    const embed = new EmbedBuilder()
      .setTitle(`🏷️ 태그 목록 (${tags.length}개)`)
      .setColor(BRAND_COLOR)
      .setDescription(TAG_GROUP_KEYS.map(section).join('\n\n').slice(0, 4000))
      .setFooter({ text: '업로드할 때 "태그" 옵션에 쉼표로 구분해서 입력하세요. 관리자는 /관리 태그추가 로 늘릴 수 있어요.' });
    await i.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  private async cmdAdmin(i: ChatInputCommandInteraction) {
    const actor = actorOf(i, this.config);
    if (!actor.isAdmin) throw new UserError('관리자만 사용할 수 있어요.');
    const sub = i.options.getSubcommand();
    const done = (content: string) => i.reply({ content, flags: MessageFlags.Ephemeral });
    this.tagCache = null;
    const rawGroup = sub.startsWith('tag-') ? i.options.getString('group') : null;
    const group: TagGroup = isTagGroup(rawGroup) ? rawGroup : 'gd';
    const gl = TAG_GROUPS[group].label;
    switch (sub) {
      case 'tag-add': {
        const t = await this.community.addTag(i.options.getString('name', true), i.options.getString('description'), actor, group);
        return void (await done(`🏷️ ${gl} 태그 \`${t.name}\` 를 추가했어요.`));
      }
      case 'tag-remove': {
        const name = i.options.getString('name', true);
        const { refIds } = await this.community.removeTag(name, actor, group);
        this.refs.refreshArchives(refIds);
        return void (await done(`🗑️ ${gl} 태그 \`${name}\` 를 삭제했어요. (레퍼런스 ${refIds.length}개에서 빠짐)`));
      }
      case 'tag-rename': {
        const from = i.options.getString('from', true);
        const to = i.options.getString('to', true);
        const res = await this.community.renameTag(from, to, actor, group);
        this.refs.refreshArchives(res.refIds);
        return void (await done(`✏️ ${gl} 태그 \`${res.from}\` → \`${res.to}\` (레퍼런스 ${res.refIds.length}개에 적용)`));
      }
      case 'tag-describe': {
        const name = i.options.getString('name', true);
        await this.community.describeTag(name, i.options.getString('description'), actor, group);
        return void (await done(`✏️ ${gl} 태그 \`${name}\` 설명을 바꿨어요.`));
      }
      case 'score': {
        const user = i.options.getUser('user', true);
        const amount = i.options.getInteger('amount', true);
        const member = await i.guild?.members.fetch(user.id).catch(() => null);
        await this.community.upsertUser(userInfo(user, member));
        const s = await this.community.adjustScore(user.id, amount, i.options.getString('reason'), actor);
        return void (await done(`✅ <@${user.id}> 점수 ${amount > 0 ? '+' : ''}${amount} → 현재 **${s?.score ?? 0}점** (${s?.rank ?? '-'}위)`));
      }
      case 'highlight': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const posted = await this.highlight.post();
        if (posted) await auditRepo.add(this.ctxDb, { actorId: actor.id, action: 'highlight.post', summary: '주간 인기 레퍼런스 직접 게시' });
        return void (await i.editReply(posted ? '📣 주간 인기 레퍼런스를 게시했어요.' : '게시할 채널(HIGHLIGHT_CHANNEL_ID)이 없거나 이번 주 반응이 없어요.'));
      }
      case 'stats': {
        const stats = await this.community.stats();
        const lines = Object.entries(CATEGORIES).map(([k, v]) => `${v.emoji} ${v.label}: **${stats.categories[k] ?? 0}**`);
        return void (await done(`📊 전체 레퍼런스 **${stats.total}개**\n${lines.join('\n')}`));
      }
    }
  }

  private async cmdLink(i: ChatInputCommandInteraction) {
    await this.community.approveDeviceCode(i.options.getString('code', true), userInfo(i.user, i.member));
    await i.reply({
      content: '🔗 연동 완료! 포토샵 플러그인이나 사이트로 돌아가면 자동으로 로그인돼요.\n(내가 요청한 코드가 아니라면 관리자에게 알려주세요.)',
      flags: MessageFlags.Ephemeral,
    });
  }

  private async cmdHelp(i: ChatInputCommandInteraction) {
    const site = this.config.publicBaseUrl;
    const embed = new EmbedBuilder()
      .setTitle('📚 GFX References 사용법')
      .setColor(BRAND_COLOR)
      .setURL(site)
      .setDescription(
        [
          '**레퍼런스 올리기**',
          '`/업로드` 이미지 · 분류 · (맵이름) · 제작자 · 태그 — 원본은 서버 아카이브에, 미리보기는 데이터베이스에 저장돼요.',
          `올릴 때마다 **+${this.config.scoring.pointsPerUpload}점**, 내 레퍼런스가 반응을 받으면 ${reactionPointsText(this.config)}점`,
          '',
          '**찾기**',
          '`/검색` 검색어 · 분류 · 태그 · 색상 · 제작자 · 정렬',
          '`/랜덤` 랜덤 레퍼런스 · `/인기` 기간별 인기 · `/보기` 번호로 보기',
          '`/색상 계열` 색 계열 · `/색상 코드` #hex 로 찾기 · `/색상 비슷한` 색감이 비슷한 것',
          '',
          '**반응 / 점수**',
          `카드 아래 ${this.config.reactionEmojis.join(' ')} 버튼이나 아카이브 메시지 반응으로 투표해요.`,
          '`/랭킹` 기여 랭킹 · `/프로필` 내 점수',
          '',
          '**관리**',
          '`/수정` `/삭제` 내가 올린 레퍼런스 · `/태그목록` · `/관리` (관리자)',
          '',
          '**사이트 & 포토샵 플러그인**',
          `${site} 에서 검색하고 원본을 받을 수 있어요 (디스코드 로그인).`,
          '포토샵 플러그인에서 표시되는 코드를 `/연동 코드:XXXX-XXXX` 로 입력하면 연결돼요.',
        ].join('\n'),
      );
    await i.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }

  // ── 버튼 ────────────────────────────────────────────────

  private async onButton(i: ButtonInteraction): Promise<void> {
    const [kind, a, b, c] = i.customId.split(':');
    switch (kind) {
      case 'psd': {
        // PSD 받기 신청 승인 / 거절 (올린 사람의 DM 에서)
        const action = a === 'grant' ? 'grant' : 'deny';
        const res = await this.ctx.psd.decide(Number(b), c, action, { id: i.user.id, isAdmin: false });
        const requester = (await usersRepo.get(this.ctx.db, c).catch(() => null)) ?? { id: c, username: c };
        const result = action === 'grant' ? '✅ 승인했어요. 이제 받을 수 있어요.' : '🙅 거절했어요.';
        await i.update({ embeds: [this.psdRequestEmbed(res.psd, requester, null, this.ctx.psd.siteUrl(res.psd), result)], components: [] });
        return;
      }
      case 'sc': {
        // 쇼케이스 재생목록 요청 승인 / 거절 (관리자만)
        const actor = actorOf(i, this.config);
        if (!actor.isAdmin) return void (await i.reply({ content: '관리자만 처리할 수 있어요.', flags: MessageFlags.Ephemeral }));
        const approve = a === 'approve';
        const req = await this.ctx.showcase.decide(Number(b), approve, actor);
        const result = approve ? `✅ <@${i.user.id}> 님이 승인했어요. 가져오는 중…` : `🙅 <@${i.user.id}> 님이 거절했어요.`;
        await i.update({ embeds: [this.showcaseRequestEmbed(req, `https://www.youtube.com/playlist?list=${req.playlistId}`, result)], components: [] });
        return;
      }
      case 'v': {
        if (b === 'noop') return void (await i.deferUpdate());
        const session = this.viewer.get(a);
        if (!session) {
          return void (await i.reply({ content: '⌛ 결과가 만료되었어요. 명령어를 다시 실행해 주세요.', flags: MessageFlags.Ephemeral }));
        }
        if (session.ownerId !== i.user.id) {
          return void (await i.reply({ content: '직접 명령어를 실행해서 넘겨보세요! (`/검색`, `/랜덤` …)', flags: MessageFlags.Ephemeral }));
        }
        await i.deferUpdate();
        const msg = await this.viewer.render(session, Number(b));
        await i.editReply({ ...msg, attachments: [] });
        return;
      }
      case 'rx': {
        const refId = Number(a);
        const emoji = this.config.reactionEmojis[Number(b)];
        if (!emoji) return void (await i.deferUpdate());
        const res = await this.refs.toggleReaction(refId, userInfo(i.user, i.member), emoji);
        const rows = i.message.components.filter((r) => r.type === 1).map((r) => r.toJSON()) as Parameters<typeof withUpdatedReactionCounts>[0];
        await i.update({ components: withUpdatedReactionCounts(rows, refId, this.config.reactionEmojis, res.reactions) });
        if (!res.active) {
          const ref = await this.refs.get(refId);
          if (ref) void this.syncReactionRemoval(ref, i.user.id, emoji);
        }
        await i.followUp({ content: res.active ? `${emoji} 반응을 남겼어요!` : `${emoji} 반응을 취소했어요.`, flags: MessageFlags.Ephemeral });
        return;
      }
      case 'og': {
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const ref = await this.refs.require(Number(a));
        const file = await this.refs.fetchOriginal(ref);
        const jump = ref.archiveChannelId && ref.archiveMessageId && this.config.discord.guildId
          ? `https://discord.com/channels/${this.config.discord.guildId}/${ref.archiveChannelId}/${ref.archiveMessageId}`
          : null;
        await i.editReply({
          content: `📥 **#${ref.id} · ${ref.title}** 원본 (${ref.width}×${ref.height})${jump ? `\n아카이브: ${jump}` : ''}`,
          files: [new AttachmentBuilder(file.data, { name: this.refs.downloadFilename(ref, file) })],
        });
        return;
      }
      case 'sm': {
        const id = Number(a);
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        await this.openViewer(i, {
          title: `🎨 #${id} 와 비슷한 색감`,
          emptyText: `🎨 #${id} 와 색감이 비슷한 레퍼런스가 아직 없어요.`,
          load: (offset) => this.refs.similar(id, { limit: 1, offset }),
        });
        return;
      }
      case 'up': {
        const pending = this.pendingUploads.get(b);
        if (!pending) return void (await i.update({ content: '⌛ 업로드 대기 시간이 지났어요. 다시 올려주세요.', embeds: [], components: [], files: [] }));
        if (pending.userId !== i.user.id) return void (await i.reply({ content: '본인 업로드만 결정할 수 있어요.', flags: MessageFlags.Ephemeral }));
        this.pendingUploads.delete(b);
        if (a === 'cancel') return void (await i.update({ content: '업로드를 취소했어요.', embeds: [], components: [], attachments: [] }));
        await i.update({ content: '⏳ 업로드 중…', embeds: [], components: [], attachments: [] });
        await this.finishUpload(i, pending.input, true);
        return;
      }
      case 'del': {
        if (a === 'no') return void (await i.update({ content: '삭제를 취소했어요.', components: [] }));
        const ref = await this.refs.delete(Number(b), actorOf(i, this.config));
        void this.ctx.psd.removeOrphans().catch(() => undefined);
        await i.update({ content: `🗑️ **#${ref.id} · ${ref.title}** 을(를) 삭제했어요.`, components: [] });
        return;
      }
      case 'lb': {
        await i.update(await this.leaderboardMessage(Math.max(1, Number(a))));
        return;
      }
    }
    await i.deferUpdate();
  }

  // ── 자동완성 ────────────────────────────────────────────

  /** group 을 비우면 두 태그군 이름을 모두 (중복 없이) */
  private async tagNames(group?: TagGroup): Promise<string[]> {
    if (!this.tagCache || Date.now() - this.tagCache.at > 60_000) {
      const [gd, nongd] = await Promise.all([this.community.tagNames('gd'), this.community.tagNames('nongd')]);
      this.tagCache = { at: Date.now(), names: { gd, nongd } };
    }
    const names = this.tagCache.names;
    return group ? names[group] : [...new Set([...names.gd, ...names.nongd])];
  }

  /** 자동완성 중인 명령어에서 태그군 알아내기 (분류 · 태그군 옵션이 있으면 그것으로) */
  private autocompleteGroup(i: AutocompleteInteraction): TagGroup | undefined {
    const opt = (name: string): string | null => {
      try {
        return i.options.getString(name);
      } catch {
        return null;
      }
    };
    const g = opt('group');
    if (isTagGroup(g)) return g;
    if (i.commandName === 'admin') return 'gd';
    const c = opt('category');
    return isCategory(c) ? tagGroupOf(c) : i.commandName === 'upload' ? 'gd' : undefined;
  }

  private async onAutocomplete(i: AutocompleteInteraction): Promise<void> {
    const focused = i.options.getFocused(true);
    const value = String(focused.value ?? '');
    let choices: { name: string; value: string | number }[] = [];

    if (['tags', 'add_tags', 'remove_tags'].includes(focused.name)) {
      // 에셋 · 플러그인 · 텍스쳐팩 명령어는 그 종류의 태그로
      const kindByCommand: Record<string, ResourceKind> = { 'upload-asset': 'asset', 'upload-plugin': 'plugin', 'upload-texturepack': 'texturepack' };
      const kind = kindByCommand[i.commandName];
      const all = kind ? (await this.ctx.resources.listTags(kind)).map((t) => t.name) : await this.tagNames(this.autocompleteGroup(i));
      const parts = value.split(',');
      const last = parts.pop()!.trim().toLowerCase();
      const prefix = parts.map((p) => p.trim()).filter(Boolean);
      const used = new Set(prefix.map((p) => p.toLowerCase()));
      const matches = all.filter((t) => !used.has(t) && t.includes(last)).slice(0, 25);
      choices = matches.map((t) => {
        const v = [...prefix, t].join(', ').slice(0, 100);
        return { name: v, value: v };
      });
      if (!choices.length && value) choices = [{ name: value.slice(0, 100), value: value.slice(0, 100) }];
    } else if (focused.name === 'name' || focused.name === 'from') {
      const all = await this.tagNames(this.autocompleteGroup(i));
      choices = all.filter((t) => t.includes(value.toLowerCase())).slice(0, 25).map((t) => ({ name: t, value: t }));
    } else if (focused.name === 'creator') {
      // "A, B" 처럼 여러 명을 적는 중이면 마지막 이름만 찾아서 앞부분에 이어 붙임
      const cut = value.lastIndexOf(',');
      const head = cut >= 0 ? `${value.slice(0, cut + 1).trim()} ` : '';
      const names = await this.refs.creators(value.slice(cut + 1), 25);
      choices = names
        .map((n) => head + n)
        .filter((n) => n.length <= 100)
        .map((n) => ({ name: n, value: n }));
    } else if (focused.name === 'id') {
      const rows = await this.refs.suggest(value, 25);
      choices = rows.map((r) => ({ name: `#${r.id} · ${r.title} (${CATEGORIES[r.category].shortLabel})`.slice(0, 100), value: r.id }));
    }
    await i.respond(choices);
  }

  // ── 아카이브 메시지 반응 동기화 ─────────────────────────

  private async onReaction(reaction: MessageReaction | PartialMessageReaction, user: User | PartialUser, added: boolean) {
    try {
      if (user.bot) return;
      if (!this.archive.allChannelIds().has(reaction.message.channelId)) return;
      const emoji = reaction.emoji.name;
      if (!this.refs.isReactionEmoji(emoji)) return;
      const ref = await this.refs.getByArchiveMessage(reaction.message.id);
      if (!ref) return;
      const full = user.partial ? await user.fetch() : user;
      const member = reaction.message.guild ? await reaction.message.guild.members.fetch(full.id).catch(() => null) : null;
      await this.refs.setReaction(ref.id, userInfo(full, member), emoji!, added);
    } catch (err) {
      log.warn('반응 동기화 실패', err);
    }
  }
}

export async function startBot(ctx: AppContext): Promise<BotRuntime> {
  const bot = new BotRuntime(ctx);
  if (ctx.config.archiveDriver === 'discord') ctx.refs.setArchive(bot.archive);
  await bot.start();
  return bot;
}
