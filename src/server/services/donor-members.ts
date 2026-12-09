import { cookies, headers } from 'next/headers';
import bcrypt from 'bcryptjs';
import { prisma } from '@/server/db';
import { kv, consumeAttempt } from '@/server/redis';
import { clientIpFrom } from '@/server/rate-limit';
import { newId, normalizeMerchantCode } from '@/lib/id';
import { encrypt, generateNumericCode, generateToken, hmac, maskPhone, normalizePhone, phoneHash, randomCodeString, safeEqual, tokenHash } from '@/lib/crypto';
import { addDays } from '@/lib/datetime';
import { env, isLocal } from '@/lib/env';
import { logger } from '@/lib/logger';
import { getMtAdapter } from '@/server/adapters/mt';
import { applyMtTemplateOverride, tplPhoneLinkVerify } from '@/server/services/mt-templates';
import { PAID_STATUSES } from '@/components/studio/shared';
import { sendDonorEmailVerification, sendDonorPasswordResetMail } from './mail';
import { mailIsLive } from '@/server/adapters/mail';
import type { DonorMemberStatus } from '@/generated/prisma/enums';

/**
 * 기관 후원페이지 전용 후원 회원.
 *
 * 원칙
 *  - 회원은 한 기관에만 속한다. 같은 이메일로 다른 기관에 따로 가입할 수 있고 서로 연결되지 않는다.
 *  - 쿠키는 기관 코드별로 따로 둔다(givesign_donor_<코드>). 세션 행에도 기관을 기록해 두고, 읽을 때
 *    요청한 기관과 다르면 로그인으로 보지 않는다. A 기관에서 로그인한 상태로 B 기관 페이지에 가면 비로그인이다.
 *  - 관리자·기관 담당자·기존 통합 후원자 계정(app_user / givesign_session)과 섞이지 않는다.
 *  - 회원 화면은 그 기관 후원만 보여 준다. 후원 내역 연결은 휴대폰 인증(phoneHash)으로만 한다.
 */

export const DONOR_SESSION_DAYS = 30;
const OTP_TTL_SEC = 300;
const OTP_MAX_ATTEMPTS = 5;
const OTP_SEND_WINDOW_SEC = 600;
const OTP_SEND_MAX = 3;
const LOGIN_FAIL_WINDOW_SEC = 900;
const LOGIN_FAIL_MAX = 8;

/** 존재하지 않는 이메일에도 같은 시간이 걸리도록 비교에 쓰는 더미 해시(계정 존재 여부 노출 방지). */
const DUMMY_HASH = bcrypt.hashSync('givesign-donor-dummy', 10);

export class DonorMemberError extends Error {
  /** 화면 이동(쿼리스트링)으로 전달할 때 쓰는 고정 코드. 문구 원문을 주소에 싣지 않는다. */
  constructor(message: string, readonly code?: DonorSocialErrorCode) {
    super(message);
  }
}

/**
 * 간편 로그인 실패 코드 → 화면 문구. 기관 후원 로그인 화면은 이 표에 있는 코드만 문구로 바꿔 보여 준다.
 * 쿼리스트링의 임의 문구를 그대로 그리면 정품 도메인 위에 피싱 문구를 띄울 수 있다(점검 B).
 */
export const DONOR_SOCIAL_ERRORS = {
  social_error: '간편 로그인에 실패했습니다. 잠시 후 다시 시도해 주세요.',
  social_expired: '로그인 요청이 만료되었습니다. 다시 시도해 주세요.',
  social_profile: '간편 로그인 정보를 받지 못했습니다. 다시 시도해 주세요.',
  social_suspended: '이용이 정지된 회원입니다. 기관 또는 고객센터로 문의해 주세요.',
  social_withdrawn: '탈퇴한 회원입니다. 다시 가입해 주세요.',
  social_email_taken:
    '이 기관에 같은 이메일로 가입한 회원이 있어 간편 로그인 계정을 자동으로 합치지 않았습니다. 그 이메일로 가입한 적이 있다면 이메일과 비밀번호로 로그인해 주세요. 가입한 적이 없는데 이 안내가 보인다면 다른 사람이 내 이메일로 먼저 가입했을 수 있으니 기관 또는 고객센터로 알려 주세요. (기브싸인은 아직 이메일 인증 메일을 보내지 않아 가입 이메일의 소유를 확인하지 못합니다)',
} as const;
export type DonorSocialErrorCode = keyof typeof DONOR_SOCIAL_ERRORS;

/** 쿼리스트링 코드를 고정 문구로. 표에 없는 값은 null(호출부가 기본 문구를 쓴다). */
export function donorSocialErrorMessage(code: string | undefined | null): string | null {
  if (!code) return null;
  return Object.prototype.hasOwnProperty.call(DONOR_SOCIAL_ERRORS, code) ? DONOR_SOCIAL_ERRORS[code as DonorSocialErrorCode] : null;
}

export function donorCookieName(code: string) {
  return `givesign_donor_${normalizeMerchantCode(code).replace(/[^A-Z0-9]/g, '')}`;
}

export function normalizeEmail(raw: string) {
  return raw.trim().toLowerCase();
}

/** 공개 후원페이지가 열리는(승인·활성) 기관만 회원 가입·로그인을 받는다. */
export async function findDonationOrg(code: string) {
  return prisma.merchantProfile.findFirst({
    where: { code: normalizeMerchantCode(code), status: 'APPROVED', user: { status: 'ACTIVE', deletedAt: null } },
    select: { id: true, code: true, displayName: true, avatarUrl: true },
  });
}

async function issueSession(memberId: string, merchant: { id: string; code: string }) {
  const token = generateToken(32);
  const h = await headers();
  await prisma.donorSession.create({
    data: {
      id: newId(),
      memberId,
      merchantId: merchant.id,
      tokenHash: tokenHash(token),
      ip: clientIpFrom((n) => h.get(n)),
      userAgent: h.get('user-agent')?.slice(0, 300) ?? null,
      expiresAt: addDays(new Date(), DONOR_SESSION_DAYS),
    },
  });
  const jar = await cookies();
  jar.set(donorCookieName(merchant.code), token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' && env.baseUrl.startsWith('https'),
    path: '/',
    maxAge: DONOR_SESSION_DAYS * 86400,
  });
  await prisma.donorMember.update({ where: { id: memberId }, data: { lastLoginAt: new Date() } });
}

export interface DonorViewer {
  id: string;
  name: string;
  email: string;
  avatarIndex: number;
  phoneMasked: string | null;
  phoneVerified: boolean;
  merchantId: string;
}

/** 이 기관 후원페이지의 로그인 회원. 다른 기관 세션·정지·탈퇴·만료는 모두 null. */
export async function getDonorMember(org: { id: string; code: string }): Promise<DonorViewer | null> {
  const jar = await cookies();
  const token = jar.get(donorCookieName(org.code))?.value;
  if (!token) return null;
  const s = await prisma.donorSession.findUnique({ where: { tokenHash: tokenHash(token) }, include: { member: true } });
  if (!s || s.revokedAt || s.expiresAt < new Date()) return null;
  // 세션과 회원이 모두 이 기관 소속이어야 한다.
  if (s.merchantId !== org.id || s.member.merchantId !== org.id) return null;
  if (s.member.status !== 'ACTIVE') return null;
  return {
    id: s.member.id,
    name: s.member.name,
    email: s.member.email,
    avatarIndex: s.member.avatarIndex,
    phoneMasked: s.member.phoneMasked,
    phoneVerified: Boolean(s.member.phoneVerifiedAt),
    merchantId: s.member.merchantId,
  };
}

export async function signupDonorMember(
  org: { id: string; code: string },
  input: { email: string; name: string; password: string; marketingAgreed: boolean },
) {
  const email = normalizeEmail(input.email);
  const exists = await prisma.donorMember.findUnique({ where: { merchantId_email: { merchantId: org.id, email } }, select: { id: true } });
  if (exists) throw new DonorMemberError('이 기관에 이미 가입된 이메일입니다. 로그인해 주세요.');
  const id = newId();
  try {
    await prisma.donorMember.create({
      data: {
        id,
        merchantId: org.id,
        email,
        name: input.name.trim(),
        passwordHash: await bcrypt.hash(input.password, 10),
        marketingAgreed: input.marketingAgreed,
        termsAgreedAt: new Date(),
      },
    });
  } catch (e) {
    if ((e as { code?: string })?.code === 'P2002') throw new DonorMemberError('이 기관에 이미 가입된 이메일입니다. 로그인해 주세요.');
    throw e;
  }
  await issueSession(id, org);
  // 메일 공급자가 실연동일 때만 이메일 인증 링크를 보낸다(아니면 지금처럼 보내지 않는다). 실패해도 가입은 유지한다.
  await sendDonorEmailVerification(org, id).catch((e) => logger.error('후원 회원 인증 메일 준비 실패', { message: (e as Error).message }));
  return id;
}

export async function loginDonorMember(org: { id: string; code: string }, rawEmail: string, password: string) {
  const email = normalizeEmail(rawEmail);
  const failKey = `donor:login-fail:${org.id}:${hmac(email, env.crypto.sessionSecret)}`;
  const fails = Number((await kv.get(failKey)) ?? 0);
  if (fails >= LOGIN_FAIL_MAX) throw new DonorMemberError('로그인 시도가 너무 많습니다. 15분 뒤에 다시 시도해 주세요.');

  const member = await prisma.donorMember.findUnique({ where: { merchantId_email: { merchantId: org.id, email } } });
  const ok = await bcrypt.compare(password, member?.passwordHash || DUMMY_HASH);
  if (!member || !ok) {
    await kv.incr(failKey, LOGIN_FAIL_WINDOW_SEC);
    throw new DonorMemberError('이메일 또는 비밀번호가 맞지 않습니다.');
  }
  if (member.status === 'SUSPENDED') throw new DonorMemberError('이용이 정지된 회원입니다. 기관 또는 고객센터로 문의해 주세요.');
  if (member.status !== 'ACTIVE') throw new DonorMemberError('이메일 또는 비밀번호가 맞지 않습니다.');
  await kv.del(failKey);
  await issueSession(member.id, org);
  return member.id;
}

export async function logoutDonorMember(org: { code: string }) {
  const jar = await cookies();
  const name = donorCookieName(org.code);
  const token = jar.get(name)?.value;
  if (token) await prisma.donorSession.updateMany({ where: { tokenHash: tokenHash(token), revokedAt: null }, data: { revokedAt: new Date() } });
  jar.delete(name);
}

/** 탈퇴: 개인정보를 지우고 세션을 끊는다. 행은 감사·통계용으로 남긴다(같은 이메일로 다시 가입할 수 있게 이메일은 비운다). */
export async function withdrawDonorMember(memberId: string) {
  await prisma.$transaction([
    prisma.donorMember.update({
      where: { id: memberId },
      data: {
        status: 'WITHDRAWN',
        withdrawnAt: new Date(),
        email: `withdrawn+${memberId}@deleted.local`,
        name: '탈퇴 회원',
        passwordHash: '',
        phoneHash: null,
        phoneEnc: null,
        phoneMasked: null,
        phoneVerifiedAt: null,
        marketingAgreed: false,
      },
    }),
    prisma.donorSession.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date() } }),
    prisma.donorSocialAccount.deleteMany({ where: { memberId } }),
  ]);
}

// ---------------------------------------------------------------- 소셜 간편 로그인(카카오·네이버)

export type DonorSocialProvider = 'kakao' | 'naver';

/** 사업자 사용자 식별자는 원문 대신 기관·사업자별 해시로만 저장한다. */
function socialUserHash(merchantId: string, provider: string, providerUserId: string) {
  return hmac(`donor-social:${merchantId}:${provider}:${providerUserId}`, env.crypto.sessionSecret);
}

/**
 * 소셜 프로필로 이 기관 후원 회원 로그인(없으면 가입).
 * 같은 사람이라도 기관마다 따로 연결된다. 실제 프로필은 OAuth 콜백에서만 얻는다(API 키 연결 전에는 호출되지 않는다).
 * 같은 이메일의 기존 회원이 있으면 자동으로 합치지 않는다(사업자 이메일 검증 여부를 알 수 없어 계정 탈취 위험).
 */
export async function loginDonorWithSocial(
  org: { id: string; code: string },
  profile: { provider: DonorSocialProvider; providerUserId: string; email?: string; name?: string },
) {
  if (!profile.providerUserId) throw new DonorMemberError(DONOR_SOCIAL_ERRORS.social_profile, 'social_profile');
  const hash = socialUserHash(org.id, profile.provider, profile.providerUserId);
  const linked = await prisma.donorSocialAccount.findUnique({
    where: { merchantId_provider_providerUserHash: { merchantId: org.id, provider: profile.provider, providerUserHash: hash } },
    include: { member: { select: { id: true, status: true } } },
  });
  if (linked) {
    if (linked.member.status === 'SUSPENDED') throw new DonorMemberError(DONOR_SOCIAL_ERRORS.social_suspended, 'social_suspended');
    if (linked.member.status !== 'ACTIVE') throw new DonorMemberError(DONOR_SOCIAL_ERRORS.social_withdrawn, 'social_withdrawn');
    await prisma.donorSocialAccount.update({ where: { id: linked.id }, data: { lastLoginAt: new Date() } });
    await issueSession(linked.member.id, org);
    return { memberId: linked.member.id, created: false };
  }
  const label = profile.provider === 'kakao' ? '카카오' : '네이버';
  const email = profile.email ? normalizeEmail(profile.email) : `${profile.provider}+${hash.slice(0, 16)}@social.givesign.local`;
  const taken = await prisma.donorMember.findUnique({ where: { merchantId_email: { merchantId: org.id, email } }, select: { id: true } });
  // 같은 이메일의 회원이 있으면 합치지 않는다. 이메일 소유 확인(인증 메일)이 없어 그 회원이 진짜 주인인지,
  // 사업자 쪽 이메일이 검증된 것인지 알 수 없기 때문이다. 대신 선점 가능성까지 사실대로 안내한다.
  if (taken) throw new DonorMemberError(DONOR_SOCIAL_ERRORS.social_email_taken, 'social_email_taken');
  const id = newId();
  await prisma.$transaction([
    prisma.donorMember.create({
      data: {
        id,
        merchantId: org.id,
        email,
        name: (profile.name?.trim() || `${label} 회원`).slice(0, 20),
        // 간편 로그인 회원은 비밀번호 로그인을 쓰지 않는다(무작위 값의 해시라 어떤 비밀번호와도 맞지 않는다).
        passwordHash: await bcrypt.hash(generateToken(24), 10),
        termsAgreedAt: new Date(),
      },
    }),
    prisma.donorSocialAccount.create({ data: { id: newId(), memberId: id, merchantId: org.id, provider: profile.provider, providerUserHash: hash, lastLoginAt: new Date() } }),
  ]);
  await issueSession(id, org);
  return { memberId: id, created: true };
}

// ---------------------------------------------------------------- 테스트 로그인(APP_ENV=local 전용)

export const TEST_DONOR_EMAIL = 'test-donor@givesign.kr';
const TEST_DONOR_PHONE = '01012345678';

/**
 * 기관 후원자 테스트 로그인. 이 기관의 테스트 회원을 만들거나 찾아 바로 로그인한다.
 * 시드 후원자 번호(010-1234-5678)를 이 기관에서 아무도 인증하지 않았다면 연결해 두어 마이페이지에 후원 내역이 보이게 한다.
 */
export async function testLoginDonor(org: { id: string; code: string }) {
  if (!isLocal) throw new DonorMemberError('이 환경에서는 테스트 로그인을 사용할 수 없습니다. (APP_ENV=local 전용)');
  let member = await prisma.donorMember.findUnique({ where: { merchantId_email: { merchantId: org.id, email: TEST_DONOR_EMAIL } } });
  if (!member) {
    member = await prisma.donorMember.create({
      data: { id: newId(), merchantId: org.id, email: TEST_DONOR_EMAIL, name: '테스트 후원자', passwordHash: await bcrypt.hash('givesign1234!', 10), termsAgreedAt: new Date() },
    });
  }
  if (member.status !== 'ACTIVE') {
    member = await prisma.donorMember.update({ where: { id: member.id }, data: { status: 'ACTIVE', adminNote: null } });
  }
  if (!member.phoneHash) {
    const ph = phoneHash(TEST_DONOR_PHONE);
    const taken = await prisma.donorMember.findFirst({ where: { merchantId: org.id, phoneHash: ph }, select: { id: true } });
    if (!taken) {
      await prisma.donorMember.update({
        where: { id: member.id },
        data: { phoneHash: ph, phoneEnc: encrypt(TEST_DONOR_PHONE), phoneMasked: maskPhone(TEST_DONOR_PHONE), phoneVerifiedAt: new Date() },
      });
    }
  }
  await issueSession(member.id, org);
  return member.id;
}

// ---------------------------------------------------------------- 휴대폰 인증(후원 내역 연결)

interface OtpRecord { ph: string; pe: string; pm: string; ch: string }
const otpKey = (memberId: string) => `donor:otp:${memberId}`;
const otpTryKey = (memberId: string) => `donor:otp-try:${memberId}`;
const codeDigest = (code: string) => hmac(code, env.crypto.sessionSecret);

export async function requestDonorPhoneOtp(member: DonorViewer, rawPhone: string) {
  const phone = normalizePhone(rawPhone);
  if (!/^01[0-9]{8,9}$/.test(phone)) throw new DonorMemberError('휴대전화 번호 형식을 확인해 주세요. (예: 010-1234-5678)');
  const ph = phoneHash(phone);
  const [byMember, byPhone] = await Promise.all([
    kv.incr(`donor:otp-send:m:${member.id}`, OTP_SEND_WINDOW_SEC),
    kv.incr(`donor:otp-send:p:${ph}`, OTP_SEND_WINDOW_SEC),
  ]);
  if (byMember > OTP_SEND_MAX || byPhone > OTP_SEND_MAX) throw new DonorMemberError('인증번호 발송이 너무 잦습니다. 10분 후 다시 시도해 주세요.');
  // 이 기관의 다른 회원이 이미 인증한 번호인지는 여기서 알리지 않는다(인증 전 회원 여부 탐지 방지, 점검 B).
  // 번호를 받은 사람이 인증번호를 확인하는 단계(confirmDonorPhoneOtp)에서만 알린다.

  const code = generateNumericCode(6);
  const adapter = getMtAdapter();
  const tpl = await applyMtTemplateOverride(tplPhoneLinkVerify(code));
  const sent = await adapter.send({ to: phone, text: tpl.text, templateCode: tpl.code });
  if (!sent.ok) throw new DonorMemberError('인증번호 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
  const rec: OtpRecord = { ph, pe: encrypt(phone), pm: maskPhone(phone), ch: codeDigest(code) };
  await kv.set(otpKey(member.id), JSON.stringify(rec), OTP_TTL_SEC);
  await kv.del(otpTryKey(member.id));
  logger.info('후원 회원 휴대폰 인증번호 발송', { memberId: member.id, phone: rec.pm });
  return { phoneMasked: rec.pm, devCode: isLocal && adapter.info().provider === 'mock' ? code : undefined };
}

export async function confirmDonorPhoneOtp(member: DonorViewer, rawCode: string) {
  const code = rawCode.replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) throw new DonorMemberError('인증번호 6자리를 입력해 주세요.');
  const raw = await kv.get(otpKey(member.id));
  if (!raw) throw new DonorMemberError('인증 유효시간이 지났습니다. 인증번호를 다시 요청해 주세요.');
  const rec = JSON.parse(raw) as OtpRecord;
  if (!safeEqual(codeDigest(code), rec.ch)) {
    const remain = await consumeAttempt(otpTryKey(member.id), OTP_MAX_ATTEMPTS, OTP_TTL_SEC);
    if (remain <= 0) {
      await kv.del(otpKey(member.id));
      throw new DonorMemberError(`인증번호를 ${OTP_MAX_ATTEMPTS}회 잘못 입력했습니다. 처음부터 다시 시도해 주세요.`);
    }
    throw new DonorMemberError(`인증번호가 일치하지 않습니다. (남은 시도 ${remain}회)`);
  }
  await kv.del(otpKey(member.id));
  await kv.del(otpTryKey(member.id));
  const taken = await prisma.donorMember.findFirst({ where: { merchantId: member.merchantId, phoneHash: rec.ph, id: { not: member.id } }, select: { id: true } });
  if (taken) throw new DonorMemberError('이 기관의 다른 회원이 이미 인증한 번호입니다. 기관 또는 고객센터로 문의해 주세요.');
  try {
    await prisma.donorMember.update({
      where: { id: member.id },
      data: { phoneHash: rec.ph, phoneEnc: rec.pe, phoneMasked: rec.pm, phoneVerifiedAt: new Date() },
    });
  } catch (e) {
    if ((e as { code?: string })?.code === 'P2002') throw new DonorMemberError('이 기관의 다른 회원이 이미 인증한 번호입니다.');
    throw e;
  }
  return rec.pm;
}

// ---------------------------------------------------------------- 회원 화면 데이터(이 기관 것만)

export async function donorMemberOverview(member: { id: string; merchantId: string }) {
  const m = await prisma.donorMember.findUniqueOrThrow({ where: { id: member.id }, select: { phoneHash: true } });
  if (!m.phoneHash) return { linked: false as const, charges: [], total: 0n, count: 0, recurring: [], receipts: [] };
  const payer = await prisma.payerProfile.findUnique({ where: { phoneHash: m.phoneHash }, select: { id: true } });
  if (!payer) return { linked: true as const, charges: [], total: 0n, count: 0, recurring: [], receipts: [] };
  const where = { payerId: payer.id, merchantId: member.merchantId, isTest: false, status: { in: PAID_STATUSES } };
  const [charges, agg, recurring, receipts] = await Promise.all([
    prisma.charge.findMany({
      where,
      orderBy: { paidAt: 'desc' },
      take: 50,
      select: { id: true, transactionNo: true, amount: true, message: true, paidAt: true, channel: true, anonymous: true, campaign: { select: { title: true } } },
    }),
    prisma.charge.aggregate({ where, _sum: { amount: true }, _count: { _all: true } }),
    prisma.recurringDonation.findMany({
      where: { payerId: payer.id, merchantId: member.merchantId, status: { in: ['ACTIVE', 'PAUSED', 'SUSPENDED'] } },
      select: { id: true, amount: true, dayOfMonth: true, status: true, nextChargeOn: true },
    }),
    prisma.donationReceipt.findMany({
      where: { payerId: payer.id, merchantId: member.merchantId, status: 'ISSUED' },
      orderBy: { taxYear: 'desc' },
      select: { id: true, receiptNo: true, taxYear: true, totalAmount: true },
    }),
  ]);
  return { linked: true as const, charges, total: agg._sum.amount ?? 0n, count: agg._count._all, recurring, receipts };
}

// ---------------------------------------------------------------- 관리

export async function setDonorMemberStatus(memberId: string, status: Extract<DonorMemberStatus, 'ACTIVE' | 'SUSPENDED'>, note: string | null) {
  const m = await prisma.donorMember.findUniqueOrThrow({ where: { id: memberId }, select: { status: true } });
  if (m.status === 'WITHDRAWN') throw new DonorMemberError('탈퇴한 회원은 상태를 바꿀 수 없습니다.');
  await prisma.$transaction([
    prisma.donorMember.update({ where: { id: memberId }, data: { status, adminNote: note } }),
    ...(status === 'SUSPENDED'
      ? [prisma.donorSession.updateMany({ where: { memberId, revokedAt: null }, data: { revokedAt: new Date() } })]
      : []),
  ]);
  return m.status;
}

// ---------------------------------------------------------------- 비밀번호 변경·찾기 (2026-12-09)
//
// 기관 후원 회원은 통합 계정의 /reset-password 를 쓸 수 없다(계정 표가 다르다). 그래서 회원 전용 경로를 둔다.
//  - 변경: 로그인한 회원이 지금 비밀번호를 확인하고 바꾼다. 다른 기기의 로그인은 모두 끊는다.
//  - 찾기 ①: 휴대폰을 인증해 둔 회원은 이메일 + 그 번호를 넣고, 그 번호로 받은 인증번호로 새 비밀번호를 정한다.
//  - 찾기 ②: 메일 공급자가 실연동일 때만 이메일 링크(1시간·1회)를 보낸다. 아니면 보내지 않고 보냈다고 하지 않는다.
//  - 그 밖(휴대폰 미인증 + 메일 미연동)은 통합 관리자가 임시 비밀번호를 발급한다(감사로그).
// 요청 화면은 회원이 있는지 알려 주지 않는다(계정 열거 방지).

export const DONOR_PASSWORD_MIN = 8;
export const DONOR_PASSWORD_MAX = 72;
const RESET_OTP_TTL_SEC = 300;
const RESET_LINK_TTL_SEC = 3600;
const RESET_SEND_WINDOW_SEC = 600;
const RESET_SEND_MAX = 3;
/** 임시 비밀번호 알파벳(혼동 문자 제외) */
const TEMP_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

function assertPasswordShape(password: string) {
  if (password.length < DONOR_PASSWORD_MIN) throw new DonorMemberError(`비밀번호는 ${DONOR_PASSWORD_MIN}자 이상이어야 합니다.`);
  if (password.length > DONOR_PASSWORD_MAX) throw new DonorMemberError(`비밀번호는 ${DONOR_PASSWORD_MAX}자 이내로 입력해 주세요.`);
}

/** 새 비밀번호를 적용하고 세션을 끊는다. keepTokenHash 를 주면 그 세션(지금 쓰는 기기)만 남긴다. */
async function applyDonorPassword(memberId: string, password: string, keepTokenHash?: string | null) {
  const hash = await bcrypt.hash(password, 10);
  const now = new Date();
  await prisma.$transaction([
    prisma.donorMember.update({ where: { id: memberId }, data: { passwordHash: hash } }),
    prisma.donorSession.updateMany({
      where: { memberId, revokedAt: null, ...(keepTokenHash ? { tokenHash: { not: keepTokenHash } } : {}) },
      data: { revokedAt: now },
    }),
  ]);
}

/** 간편 로그인으로만 가입한 회원인지(비밀번호를 정한 적이 없다). */
export async function donorMemberIsSocialOnly(memberId: string): Promise<boolean> {
  const n = await prisma.donorSocialAccount.count({ where: { memberId } });
  return n > 0;
}

/** 로그인한 회원의 비밀번호 변경. 지금 비밀번호가 맞아야 한다. */
export async function changeDonorPassword(org: { id: string; code: string }, member: DonorViewer, current: string, next: string) {
  assertPasswordShape(next);
  const failKey = `donor:pw-change-fail:${member.id}`;
  if (Number((await kv.get(failKey)) ?? 0) >= 5) throw new DonorMemberError('비밀번호 확인을 여러 번 틀렸습니다. 15분 뒤에 다시 시도해 주세요.');
  const row = await prisma.donorMember.findUnique({ where: { id: member.id }, select: { passwordHash: true, merchantId: true, status: true } });
  if (!row || row.merchantId !== org.id || row.status !== 'ACTIVE') throw new DonorMemberError('로그인이 필요합니다.');
  const ok = await bcrypt.compare(current, row.passwordHash || DUMMY_HASH);
  if (!ok) {
    await kv.incr(failKey, LOGIN_FAIL_WINDOW_SEC);
    throw new DonorMemberError('지금 쓰는 비밀번호가 맞지 않습니다.');
  }
  if (current === next) throw new DonorMemberError('지금 쓰는 비밀번호와 다른 비밀번호를 입력해 주세요.');
  await kv.del(failKey);
  const jar = await cookies();
  const token = jar.get(donorCookieName(org.code))?.value;
  await applyDonorPassword(member.id, next, token ? tokenHash(token) : null);
}

interface ResetOtpRecord { m: string; ch: string }
const resetOtpKey = (orgId: string, email: string) => `donor:pwreset-otp:${orgId}:${hmac(email, env.crypto.sessionSecret)}`;
const resetTryKey = (orgId: string, email: string) => `donor:pwreset-try:${orgId}:${hmac(email, env.crypto.sessionSecret)}`;

/**
 * 비밀번호 찾기 ① — 이메일 + 인증해 둔 휴대폰 번호가 모두 맞는 회원에게만 그 번호로 인증번호를 보낸다.
 * 맞는 회원이 없어도 같은 결과를 돌려준다(회원 여부·번호 일치 여부를 알려 주지 않는다).
 */
export async function requestDonorPasswordResetOtp(org: { id: string; code: string }, rawEmail: string, rawPhone: string): Promise<{ devCode?: string }> {
  const email = normalizeEmail(rawEmail);
  const phone = normalizePhone(rawPhone);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new DonorMemberError('이메일 형식을 확인해 주세요.');
  if (!/^01[0-9]{8,9}$/.test(phone)) throw new DonorMemberError('휴대전화 번호 형식을 확인해 주세요. (예: 010-1234-5678)');
  const ph = phoneHash(phone);
  const [byEmail, byPhone] = await Promise.all([
    kv.incr(`donor:pwreset-send:e:${org.id}:${hmac(email, env.crypto.sessionSecret)}`, RESET_SEND_WINDOW_SEC),
    kv.incr(`donor:pwreset-send:p:${ph}`, RESET_SEND_WINDOW_SEC),
  ]);
  if (byEmail > RESET_SEND_MAX || byPhone > RESET_SEND_MAX) throw new DonorMemberError('인증번호 요청이 너무 잦습니다. 10분 후 다시 시도해 주세요.');
  const member = await prisma.donorMember.findUnique({
    where: { merchantId_email: { merchantId: org.id, email } },
    select: { id: true, status: true, phoneHash: true, phoneVerifiedAt: true },
  });
  if (!member || member.status !== 'ACTIVE' || !member.phoneVerifiedAt || !member.phoneHash || !safeEqual(member.phoneHash, ph)) return {};
  const code = generateNumericCode(6);
  const adapter = getMtAdapter();
  const tpl = await applyMtTemplateOverride(tplPhoneLinkVerify(code));
  const sent = await adapter.send({ to: phone, text: tpl.text, templateCode: tpl.code });
  if (!sent.ok) {
    logger.error('후원 회원 비밀번호 찾기 인증번호 발송 실패', { memberId: member.id });
    return {};
  }
  const rec: ResetOtpRecord = { m: member.id, ch: codeDigest(code) };
  await kv.set(resetOtpKey(org.id, email), JSON.stringify(rec), RESET_OTP_TTL_SEC);
  await kv.del(resetTryKey(org.id, email));
  logger.info('후원 회원 비밀번호 찾기 인증번호 발송', { memberId: member.id });
  return { devCode: isLocal && adapter.info().provider === 'mock' ? code : undefined };
}

/** 비밀번호 찾기 ① 확인 — 인증번호가 맞으면 새 비밀번호를 적용하고 모든 로그인을 끊는다. */
export async function confirmDonorPasswordResetOtp(org: { id: string; code: string }, rawEmail: string, rawCode: string, password: string) {
  assertPasswordShape(password);
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/\s/g, '');
  if (!/^\d{6}$/.test(code)) throw new DonorMemberError('인증번호 6자리를 입력해 주세요.');
  const key = resetOtpKey(org.id, email);
  const raw = await kv.get(key);
  const INVALID = '인증번호가 맞지 않거나 유효 시간이 지났습니다. 인증번호를 다시 요청해 주세요.';
  if (!raw) throw new DonorMemberError(INVALID);
  const rec = JSON.parse(raw) as ResetOtpRecord;
  if (!safeEqual(codeDigest(code), rec.ch)) {
    const remain = await consumeAttempt(resetTryKey(org.id, email), OTP_MAX_ATTEMPTS, RESET_OTP_TTL_SEC);
    if (remain <= 0) {
      await kv.del(key);
      throw new DonorMemberError(`인증번호를 ${OTP_MAX_ATTEMPTS}회 잘못 입력했습니다. 처음부터 다시 시도해 주세요.`);
    }
    throw new DonorMemberError(`인증번호가 일치하지 않습니다. (남은 시도 ${remain}회)`);
  }
  await kv.del(key);
  await kv.del(resetTryKey(org.id, email));
  const member = await prisma.donorMember.findUnique({ where: { id: rec.m }, select: { id: true, merchantId: true, status: true, email: true } });
  if (!member || member.merchantId !== org.id || member.status !== 'ACTIVE' || member.email !== email) throw new DonorMemberError(INVALID);
  await applyDonorPassword(member.id, password);
  await kv.del(`donor:login-fail:${org.id}:${hmac(email, env.crypto.sessionSecret)}`);
}

const resetLinkKey = (token: string) => `donor:pwreset-link:${tokenHash(token)}`;

/**
 * 비밀번호 찾기 ② — 이메일 링크. 메일 공급자가 실연동일 때만 보낸다(아니면 아무것도 만들지 않고 false).
 * 회원이 없어도 호출부는 같은 문구로 답한다. 링크는 1시간·1회, 로그·화면에 남기지 않는다.
 */
export async function requestDonorPasswordResetMail(org: { id: string; code: string; displayName?: string }, rawEmail: string): Promise<boolean> {
  if (!mailIsLive()) return false;
  const email = normalizeEmail(rawEmail);
  const n = await kv.incr(`donor:pwreset-mail:${org.id}:${hmac(email, env.crypto.sessionSecret)}`, RESET_SEND_WINDOW_SEC);
  if (n > RESET_SEND_MAX) return true;
  const member = await prisma.donorMember.findUnique({ where: { merchantId_email: { merchantId: org.id, email } }, select: { id: true, status: true } });
  if (!member || member.status !== 'ACTIVE' || email.endsWith('@social.givesign.local') || email.endsWith('@deleted.local')) return true;
  const token = generateToken(32);
  await kv.set(resetLinkKey(token), JSON.stringify({ m: member.id, o: org.id }), RESET_LINK_TTL_SEC);
  await sendDonorPasswordResetMail(org, email, token).catch((e) => logger.error('후원 회원 비밀번호 재설정 메일 실패', { message: (e as Error).message }));
  return true;
}

/** 이메일 링크의 토큰이 지금 쓸 수 있는지(화면 표시용). 쓰지 않는다. */
export async function donorPasswordResetTokenValid(org: { id: string }, token: string): Promise<boolean> {
  if (!token || token.length > 200) return false;
  const raw = await kv.get(resetLinkKey(token));
  if (!raw) return false;
  return (JSON.parse(raw) as { o: string }).o === org.id;
}

/** 비밀번호 찾기 ② 확인 — 링크는 한 번만 쓴다. */
export async function resetDonorPasswordByToken(org: { id: string }, token: string, password: string) {
  assertPasswordShape(password);
  const INVALID = '재설정 링크가 만료되었거나 이미 사용되었습니다. 다시 요청해 주세요.';
  if (!token || token.length > 200) throw new DonorMemberError(INVALID);
  const key = resetLinkKey(token);
  const raw = await kv.get(key);
  if (!raw) throw new DonorMemberError(INVALID);
  const rec = JSON.parse(raw) as { m: string; o: string };
  if (rec.o !== org.id) throw new DonorMemberError(INVALID);
  // 한 번만: 사용 표시를 먼저 잡는다(동시 요청 1건만 통과).
  if (!(await kv.setnx(`${key}:used`, '1', RESET_LINK_TTL_SEC))) throw new DonorMemberError(INVALID);
  await kv.del(key);
  const member = await prisma.donorMember.findUnique({ where: { id: rec.m }, select: { id: true, merchantId: true, status: true } });
  if (!member || member.merchantId !== org.id || member.status !== 'ACTIVE') throw new DonorMemberError(INVALID);
  await applyDonorPassword(member.id, password);
}

/** 통합 관리자의 임시 비밀번호 발급. 원문은 한 번만 돌려주고 모든 로그인을 끊는다. 탈퇴·정지 회원은 거절. */
export async function issueDonorTempPassword(memberId: string): Promise<{ password: string; merchantId: string; emailMasked: string }> {
  const m = await prisma.donorMember.findUnique({ where: { id: memberId }, select: { id: true, status: true, merchantId: true, email: true } });
  if (!m) throw new DonorMemberError('회원을 찾을 수 없습니다.');
  if (m.status !== 'ACTIVE') throw new DonorMemberError('정상 상태의 회원에게만 임시 비밀번호를 발급할 수 있습니다.');
  const password = `${randomCodeString(TEMP_ALPHABET, 10)}!`;
  await applyDonorPassword(m.id, password);
  await kv.del(`donor:login-fail:${m.merchantId}:${hmac(m.email, env.crypto.sessionSecret)}`);
  const [local, domain = ''] = m.email.split('@');
  return { password, merchantId: m.merchantId, emailMasked: `${local!.slice(0, 2)}${'*'.repeat(Math.max(1, local!.length - 2))}@${domain}` };
}
