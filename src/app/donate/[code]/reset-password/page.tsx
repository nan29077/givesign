import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { DonorShell } from '@/components/public/donor-shell';
import { DonorResetByTokenForm, DonorResetPasswordForm } from '@/components/public/donor-auth-forms';
import { OrgLogo } from '@/components/brand/org-logo';
import { mailIsLive } from '@/server/adapters/mail';
import { donorPasswordResetTokenValid } from '@/server/services/donor-members';
import { loadDonorContext } from '../_shell';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '후원 회원 비밀번호 찾기', robots: { index: false, follow: false } };

/**
 * 기관 후원 회원 비밀번호 찾기 (2026-12-09).
 * 통합 계정의 /reset-password 와 다른 경로다(계정 표가 다르고 기관마다 독립).
 *  - 휴대폰을 인증해 둔 회원: 이메일 + 그 번호 → 인증번호 → 새 비밀번호
 *  - 메일 공급자가 실연동일 때만: 이메일 링크(?token=)
 * 회원이 있는지는 알려 주지 않는다.
 */
export default async function DonorResetPasswordPage({ params, searchParams }: { params: Promise<{ code: string }>; searchParams: Promise<{ token?: string }> }) {
  const { code } = await params;
  const sp = await searchParams;
  const ctx = await loadDonorContext(code);
  const base = `/donate/${ctx.org.code}`;
  if (ctx.viewer) redirect(`${base}/my`);
  const token = (sp.token ?? '').slice(0, 200);
  const tokenOk = token ? await donorPasswordResetTokenValid(ctx.org, token) : false;
  const mailLive = mailIsLive();
  return (
    <DonorShell org={ctx.shellOrg} viewer={null} active="login" color={ctx.color} backgroundUrl={ctx.backgroundUrl}>
      <section className="mx-5 mt-8 rounded-[32px] bg-white p-6 shadow-[0_20px_25px_-5px_rgba(0,0,0,0.06)] sm:mx-12 sm:p-8">
        <div className="text-center">
          <OrgLogo code={ctx.org.code} name={ctx.org.displayName} logoUrl={ctx.shellOrg.logoUrl} className="mx-auto h-16 w-16" />
          <h1 className="mt-4 text-[20px] font-black tracking-[-0.02em] text-ink-900">{ctx.org.displayName} 후원 회원 비밀번호 찾기</h1>
          <p className="mt-1.5 text-[12.5px] text-ink-500">이 기관 후원페이지에서 가입한 계정의 비밀번호를 새로 정합니다.</p>
        </div>
        <div className="mt-6">
          {token ? (
            tokenOk ? (
              <DonorResetByTokenForm code={ctx.org.code} token={token} color={ctx.color} loginHref={`${base}/login`} />
            ) : (
              <p className="rounded-xl bg-warning-50 px-3.5 py-2.5 text-[13px] font-semibold text-warning-500">
                재설정 링크가 만료되었거나 이미 사용되었습니다.{' '}
                <Link href={`${base}/reset-password`} className="underline">다시 요청하기</Link>
              </p>
            )
          ) : (
            <DonorResetPasswordForm code={ctx.org.code} color={ctx.color} loginHref={`${base}/login`} mailLive={mailLive} />
          )}
        </div>
        <p className="mt-5 rounded-2xl bg-ink-50 px-4 py-3 text-[11.5px] leading-relaxed text-ink-500">
          휴대폰 인증을 하지 않은 회원은 {mailLive ? '재설정 링크를 메일로 받을 수 있습니다.' : '여기서 비밀번호를 찾을 수 없습니다. 기관 또는 고객센터로 문의하면 본인 확인 후 임시 비밀번호를 발급해 드립니다.'}{' '}
          카카오·네이버 간편 로그인으로 가입한 계정에는 비밀번호가 없습니다.
        </p>
        <p className="mt-4 text-center text-[13px] text-ink-500">
          <Link href={`${base}/login`} className="font-extrabold underline" style={{ color: ctx.color }}>로그인으로 돌아가기</Link>
        </p>
      </section>
    </DonorShell>
  );
}
