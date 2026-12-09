'use server';

import { revalidatePath } from 'next/cache';
import { writeAudit } from '@/server/auth';
import { prisma } from '@/server/db';
import { issueDonorTempPassword, setDonorMemberStatus } from '@/server/services/donor-members';
import type { AdminActionState } from '@/components/admin/state';
import { assertMoneyAdmin, optText, requiredId, run, text } from './shared';

/** 기관 후원 회원 정지·해제. 정지하면 그 회원의 모든 세션을 끊는다. */
export async function setDonorMemberStatusAction(_prev: AdminActionState, f: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    const memberId = requiredId(f, 'memberId', '회원');
    const status = text(f, 'status');
    if (status !== 'ACTIVE' && status !== 'SUSPENDED') throw new Error('처리 방식을 확인해 주세요.');
    const note = optText(f, 'note')?.slice(0, 200) ?? null;
    if (status === 'SUSPENDED' && !note) throw new Error('정지 사유를 입력해 주세요.');
    const member = await prisma.donorMember.findUnique({ where: { id: memberId }, select: { merchantId: true } });
    if (!member) throw new Error('회원을 찾을 수 없습니다.');
    const before = await setDonorMemberStatus(memberId, status, note);
    await writeAudit({
      adminUserId: admin.id,
      action: status === 'SUSPENDED' ? 'DONOR_MEMBER_SUSPEND' : 'DONOR_MEMBER_ACTIVATE',
      targetType: 'DonorMember',
      targetId: memberId,
      before: { status: before },
      after: { status, merchantId: member.merchantId, note },
    });
    revalidatePath('/admin/donor-members');
    return status === 'SUSPENDED' ? '회원을 정지하고 로그인 세션을 모두 끊었습니다.' : '회원 정지를 해제했습니다.';
  });
}

/**
 * 기관 후원 회원 임시 비밀번호 발급(2026-12-09). 회원이 비밀번호를 잊었고 휴대폰 인증·메일로 찾을 수 없을 때 쓴다.
 * 임시 비밀번호는 그 계정으로 그대로 로그인할 수 있는 값이라 통합 계정과 같은 기준(최고관리자·운영·재무)으로 막는다.
 * 원문은 이 응답에서 한 번만 보이고, 그 회원의 모든 로그인을 끊는다. 본인 확인 근거(사유)를 감사로그에 남긴다.
 */
export async function issueDonorTempPasswordAction(_prev: AdminActionState, f: FormData): Promise<AdminActionState> {
  return run(async (admin) => {
    assertMoneyAdmin(admin, '임시 비밀번호 발급은 최고관리자·운영·재무 권한에서만 가능합니다.');
    const memberId = requiredId(f, 'memberId', '회원');
    const reason = optText(f, 'reason')?.slice(0, 200) ?? null;
    if (!reason || reason.length < 2) throw new Error('본인 확인 근거(사유)를 입력해 주세요.');
    const r = await issueDonorTempPassword(memberId);
    await writeAudit({
      adminUserId: admin.id,
      action: 'DONOR_MEMBER_TEMP_PASSWORD_ISSUE',
      targetType: 'DonorMember',
      targetId: memberId,
      after: { merchantId: r.merchantId, email: r.emailMasked, reason, sessionsRevoked: true },
    });
    revalidatePath('/admin/donor-members');
    return {
      message: `${r.emailMasked} 회원의 임시 비밀번호를 발급했습니다. 이 값은 지금 화면에서만 확인할 수 있습니다. 회원에게 전달하고, 로그인 뒤 바로 바꾸도록 안내해 주세요.`,
      detail: { tempPassword: r.password },
    };
  });
}
