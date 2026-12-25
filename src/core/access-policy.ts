/**
 * C01/C04 统一入口策略：所有入口只读取同一份只读快照，不各自解释开关或通道许可。
 * 拒绝优先级固定：disposed → master_off（含 managed 锁定）→ runtime_off → path_disabled。
 */
export type AccessReason = 'allowed' | 'disposed' | 'master_off' | 'runtime_off' | 'path_disabled';

export interface EffectiveChannelPolicy {
  /** 总联网开关；关闭时只允许本地模板 */
  readonly cloudEnabled: boolean;
  /** 策略放行后本地模板是否可用 */
  readonly localTemplate: boolean;
  /** 宿主模型是否被有效授权（cloud.enabled && channel.hostModel && 策略 allowed） */
  readonly hostModel: boolean;
  /** 自配 profile/直连总许可是否有效（cloud.enabled && channel.ownKey && 策略 allowed） */
  readonly ownKey: boolean;
  /** 直连 env/secret key 是否有效（ownKey 且白名单为空或包含保留字 direct） */
  readonly direct: boolean;
  /** profile 白名单：'all'=全部自配；[]=无；否则仅列出的 profile id（不含 direct） */
  readonly profiles: 'all' | readonly string[];
  /** 配置原始 allowedProviders，供只读展示 */
  readonly allowedProviders: readonly string[];
}

export interface EffectiveAccessPolicy {
  readonly allowed: boolean;
  readonly reason: AccessReason;
  readonly configuredEnabled: boolean;
  readonly runtimeEnabled: boolean;
  readonly managedLocked: boolean;
  readonly pathDisabled: boolean;
  /** 策略版本：每次运行时开关切换递增，用于丢弃已进入但策略已变的在途结果 */
  readonly revision: number;
  /** C09：授权/通道配置指纹（不含密钥明文） */
  readonly providerFingerprint?: string;
  readonly channels: EffectiveChannelPolicy;
}

export interface AccessPolicyInput {
  disposed: boolean;
  configuredEnabled: boolean;
  runtimeEnabled: boolean;
  managedLocked: boolean;
  pathDisabled: boolean;
  cloudEnabled: boolean;
  channelHostModel: boolean;
  channelOwnKey: boolean;
  channelAllowedProviders: readonly string[];
  revision?: number;
  providerFingerprint?: string;
}

export function computeAccessPolicy(input: AccessPolicyInput): EffectiveAccessPolicy {
  let reason: AccessReason = 'allowed';
  if (input.disposed) reason = 'disposed';
  else if (!input.configuredEnabled) reason = 'master_off';
  else if (!input.runtimeEnabled) reason = 'runtime_off';
  else if (input.pathDisabled) reason = 'path_disabled';
  const allowed = reason === 'allowed';
  const allowedProviders = [...input.channelAllowedProviders];
  const cloudEnabled = input.cloudEnabled === true;
  const ownKeyActive = allowed && cloudEnabled && input.channelOwnKey === true;
  let profiles: 'all' | readonly string[];
  if (!ownKeyActive) {
    profiles = Object.freeze([]) as readonly string[];
  } else if (allowedProviders.length === 0) {
    profiles = 'all';
  } else {
    profiles = Object.freeze(allowedProviders.filter((id) => id !== 'direct'));
  }
  const direct =
    ownKeyActive &&
    (allowedProviders.length === 0 || allowedProviders.includes('direct'));
  const channels: EffectiveChannelPolicy = Object.freeze({
    cloudEnabled,
    localTemplate: allowed,
    hostModel: allowed && cloudEnabled && input.channelHostModel === true,
    ownKey: ownKeyActive,
    direct,
    profiles: profiles === 'all' ? 'all' : profiles,
    allowedProviders: Object.freeze([...allowedProviders]),
  });
  return Object.freeze({
    allowed,
    reason,
    configuredEnabled: input.configuredEnabled === true,
    runtimeEnabled: input.runtimeEnabled === true,
    managedLocked: input.managedLocked === true,
    pathDisabled: input.pathDisabled === true,
    revision: Number.isFinite(input.revision) ? Number(input.revision) : 0,
    ...(typeof input.providerFingerprint === 'string' && input.providerFingerprint.length > 0
      ? { providerFingerprint: input.providerFingerprint }
      : {}),
    channels,
  });
}

/** 只读策略快照的深拷贝，供 API/面板返回，避免调用方修改内部冻结对象引用 */
export function copyAccessPolicy(policy: EffectiveAccessPolicy): EffectiveAccessPolicy {
  const channels = policy.channels;
  return {
    allowed: policy.allowed,
    reason: policy.reason,
    configuredEnabled: policy.configuredEnabled,
    runtimeEnabled: policy.runtimeEnabled,
    managedLocked: policy.managedLocked,
    pathDisabled: policy.pathDisabled,
    revision: policy.revision,
    ...(policy.providerFingerprint ? { providerFingerprint: policy.providerFingerprint } : {}),
    channels: {
      cloudEnabled: channels.cloudEnabled,
      localTemplate: channels.localTemplate,
      hostModel: channels.hostModel,
      ownKey: channels.ownKey,
      direct: channels.direct,
      profiles: channels.profiles === 'all' ? 'all' : [...channels.profiles],
      allowedProviders: [...channels.allowedProviders],
    },
  };
}

export function isProfileAuthorized(channels: EffectiveChannelPolicy, profileId: string): boolean {
  if (!channels.ownKey) return false;
  if (channels.profiles === 'all') return true;
  return channels.profiles.includes(profileId);
}

export function isDirectAuthorized(channels: EffectiveChannelPolicy): boolean {
  return channels.ownKey && channels.direct;
}

export function isHostAuthorized(channels: EffectiveChannelPolicy): boolean {
  return channels.hostModel;
}

/** 模型探测/自动识别所需的显式自配许可（allowedProviders 受限时，自动识别没有可校验的已保存 id，直接拒绝） */
export function hasUnrestrictedOwnKey(channels: EffectiveChannelPolicy): boolean {
  return channels.ownKey && channels.profiles === 'all';
}