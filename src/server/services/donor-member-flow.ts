import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { issueSecureLink } from './secure-link';

/**
 * 기관 후원 회원 화면 안에서 하는 신청 (2026-12-09).
 *
 * 회원(DonorMember)은 휴대폰 인증으로 후원자(PayerProfile)와 이어진다. 그 연결을 써서
 * 정기후원 신청·결제수단 등록·자원봉사 신청을 **그 기관 회원 화면 안에서** 끝내게 한다
 * (예전에는 통합 후원자 계정으로 다시 로그인해야 했다).
 *
 * 여기서는 "회원 → 후원자" 를 찾거나 만드는 일만 한다. 신청 자체는 기존 업무 함수
 * (createRecurringDonation · applyVolunteer · 등록 보안 링크)를 그대로 부른다 — 한도·중복·약관·정원 규칙 무변경.
 * 범위는 항상 그 회원의 기관 하나다.
 */

export class MemberFlowError extends Error {}

export interface MemberPayer {
  payerId: string;
  phoneHash: string;
  /** 결제수단 등록까지 마친 후원자인지 */
  registered: boolean;
}

async function verifiedMember(member: { id: string; merchantId: string }) {
  const m = await prisma.donorMember.findUnique({
    where: { id: member.id },
    select: { status: true, merchantId: true, phoneHash: true, phoneEnc: true, phoneMasked: true, phoneVerifiedAt: true },
  });
  if (!m || m.status !== 'ACTIVE' || m.merchantId !== member.merchantId) throw new MemberFlowError('로그인이 필요합니다.');
  if (!m.phoneHash || !m.phoneEnc || !m.phoneMasked || !m.phoneVerifiedAt) return null;
  return { phoneHash: m.phoneHash, phoneEnc: m.phoneEnc, phoneMasked: m.phoneMasked };
}

/** 회원이 인증한 번호의 후원자(읽기만). 휴대폰 인증 전이거나 아직 후원자 행이 없으면 null. */
export async function memberPayer(member: { id: string; merchantId: string }): Promise<MemberPayer | null> {
  const m = await verifiedMember(member);
  if (!m) return null;
  const p = await prisma.payerProfile.findUnique({ where: { phoneHash: m.phoneHash }, select: { id: true, onboardingStatus: true } });
  if (!p || p.onboardingStatus === 'WITHDRAWN') return null;
  return { payerId: p.id, phoneHash: m.phoneHash, registered: p.onboardingStatus === 'REGISTERED' };
}

/**
 * 회원이 인증한 번호의 후원자를 찾고, 없으면 만든다(문자 후원 때 번호로 만드는 것과 같은 행).
 * 휴대폰 인증 전이면 거절한다 — 번호 소유를 확인하지 않은 회원에게 후원자 행을 만들지 않는다.
 */
export async function ensureMemberPayer(member: { id: string; merchantId: string }): Promise<MemberPayer> {
  const m = await verifiedMember(member);
  if (!m) throw new MemberFlowError('휴대폰 번호를 먼저 인증해 주세요. 마이페이지에서 인증할 수 있습니다.');
  let p = await prisma.payerProfile.findUnique({ where: { phoneHash: m.phoneHash }, select: { id: true, onboardingStatus: true, blockedAt: true } });
  if (!p) {
    try {
      p = await prisma.payerProfile.create({
        data: { id: newId(), phoneHash: m.phoneHash, phoneEnc: m.phoneEnc, phoneMasked: m.phoneMasked },
        select: { id: true, onboardingStatus: true, blockedAt: true },
      });
    } catch (e) {
      // 같은 번호로 동시에 만들면 한쪽이 유니크 위반 — 이긴 쪽 행을 읽는다.
      if ((e as { code?: string })?.code !== 'P2002') throw e;
      p = await prisma.payerProfile.findUniqueOrThrow({ where: { phoneHash: m.phoneHash }, select: { id: true, onboardingStatus: true, blockedAt: true } });
    }
  }
  if (p.onboardingStatus === 'WITHDRAWN') throw new MemberFlowError('탈퇴한 후원자 번호입니다. 고객센터로 문의해 주세요.');
  if (p.blockedAt) throw new MemberFlowError('이용이 제한된 계정입니다. 고객센터로 문의해 주세요.');
  return { payerId: p.id, phoneHash: m.phoneHash, registered: p.onboardingStatus === 'REGISTERED' };
}

/** 회원 화면에서 결제수단(계좌) 등록을 시작한다. 등록 화면(/r/[토큰])은 문자 후원 최초 등록과 같은 화면이다. */
export async function startMemberRegistration(member: { id: string; merchantId: string }): Promise<string> {
  const payer = await ensureMemberPayer(member);
  const link = await issueSecureLink({
    purpose: 'REGISTER_ACCOUNT',
    phoneHash: payer.phoneHash,
    merchantId: member.merchantId,
    payload: { channel: 'MEMBER_RECURRING' },
  });
  return `/r/${link.token}`;
}
