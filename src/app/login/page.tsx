'use client';

import { Suspense, useState, useEffect, useMemo } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import Image from 'next/image';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { PublicNav } from '@/components/public-nav';
import { toast } from 'sonner';
import { z } from 'zod';
import { BookOpen, Loader2, Mail, Lock, User, CheckCircle2, Globe, MailCheck, ArrowRight, Award, Clock, BookOpenCheck, Stethoscope, Building2 } from 'lucide-react';
import { isAdminRole, normalizeRole } from '@/lib/auth/roles';
import { resolveInstitutionSlug, withInstitutionPath } from '@/lib/tenant/path';
import { getInstitutionBranding, type InstitutionBranding } from '@/lib/tenant/branding';
import { logSignInEvent } from '@/lib/db/events';
import { joinInstitution, signupPrecheck } from '@/lib/db/memberships';
import { getReferralCodeFromCookie, getReferralSourceFromCookie } from '@/lib/referral/constants';
import { getReferralSignupNotice } from '@/lib/db/referrals';
import {
  PROFESSION_SELECT_OPTIONS,
  PROFESSION_OTHER_VALUE,
  MAX_PROFESSION_LENGTH,
  resolveProfession,
} from '@/lib/profile/professions';

const signInSchema = z.object({
  email: z.string().email('Please enter a valid email address'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
});

// Everyone who signs up is a learner. Instructors and admins are provisioned
// separately (invite or role upgrade), so the form no longer asks.
const signUpSchema = z.object({
  fullName: z.string().min(2, 'Full name must be at least 2 characters'),
  email: z.string().email('Please enter a valid email address'),
  password: z.string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Must contain at least one uppercase letter')
    .regex(/[a-z]/, 'Must contain at least one lowercase letter')
    .regex(/[0-9]/, 'Must contain at least one number'),
  profession: z.string().min(1, 'Please tell us what you do'),
  professionOther: z.string().optional(),
  organization: z.string().max(120, 'Please keep this under 120 characters').optional(),
}).refine(
  (data) => resolveProfession(data.profession, data.professionOther) !== null,
  { message: 'Please enter your profession', path: ['professionOther'] },
);

/** Map feature icon names to Lucide components */
function FeatureIcon({ icon, className }: { icon: string; className?: string }) {
  switch (icon) {
    case 'check': return <CheckCircle2 className={className} />;
    case 'globe': return <Globe className={className} />;
    case 'award': return <Award className={className} />;
    case 'clock': return <Clock className={className} />;
    case 'book': return <BookOpenCheck className={className} />;
    default: return <CheckCircle2 className={className} />;
  }
}

function LoginContent() {
  const [activeTab, setActiveTab] = useState<'signin' | 'signup'>('signin');
  const [loading, setLoading] = useState(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [resetEmail, setResetEmail] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  const [showVerificationModal, setShowVerificationModal] = useState(false);
  const [verificationEmail, setVerificationEmail] = useState('');
  // Friendly banner shown on the Sign In tab when an existing account is detected
  // during signup (dual access, migration 055).
  const [signupNotice, setSignupNotice] = useState<string | null>(null);
  // Set when sign-in fails with "Email not confirmed": offers a fresh confirmation
  // email. Without it, someone whose confirmation email never arrived (or whose
  // link expired) was stuck — Sign Up says the account exists, Sign In says verify.
  const [unconfirmedEmail, setUnconfirmedEmail] = useState<string | null>(null);
  const [resendingConfirmation, setResendingConfirmation] = useState(false);
  const [formData, setFormData] = useState({
    email: '',
    password: '',
    fullName: '',
    profession: '',
    professionOther: '',
    organization: '',
  });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const supabase = createClient();

  // Resolve institution branding from URL path
  const branding: InstitutionBranding = useMemo(() => {
    const slug = resolveInstitutionSlug(pathname);
    return getInstitutionBranding(slug);
  }, [pathname]);

  const isScago = branding.acronym === 'SCAGO';

  // Referral completion sharing (migration 076): when the learner arrived through
  // a partner's link that emails completions to the partner, say so up front.
  const [referralPartner, setReferralPartner] = useState<string | null>(null);
  useEffect(() => {
    const code = getReferralCodeFromCookie();
    if (!code) return;
    let cancelled = false;
    void getReferralSignupNotice(supabase, code, resolveInstitutionSlug(pathname) || 'gansid').then((label) => {
      if (!cancelled) setReferralPartner(label);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  // Check for verification success or errors from callback
  useEffect(() => {
    const verified = searchParams.get('verified');
    const error = searchParams.get('error');
    const tab = searchParams.get('tab');
    const notice = searchParams.get('notice');

    if (verified === 'true') {
      toast.success('Email verified successfully!', {
        description: `Your account has been verified. You can now sign in.`,
        icon: <CheckCircle2 className="h-5 w-5" />,
      });
      // Clear the URL parameters
      window.history.replaceState({}, '', withInstitutionPath('/login', pathname));
    } else if (notice === 'link_expired') {
      setSignupNotice(
        "That link has already been used or has expired. If it was a sign-up confirmation, your " +
          "email is most likely already confirmed — sign in below. If sign-in says your email " +
          "isn't confirmed yet, you can send yourself a new link from there. If it was a " +
          "password reset, use \"Forgot Password?\" to get a new one.",
      );
      window.history.replaceState({}, '', withInstitutionPath('/login', pathname));
    } else if (error) {
      toast.error('Verification Error', {
        description: decodeURIComponent(error),
      });
      // Clear the URL parameters
      window.history.replaceState({}, '', withInstitutionPath('/login', pathname));
    }

    if (tab === 'signup') {
      setActiveTab('signup');
    } else if (tab === 'signin') {
      setActiveTab('signin');
    } else if (tab === 'forgot') {
      // From /reset-password's "Request a new reset link" button.
      setActiveTab('signin');
      setShowForgotPassword(true);
    }
  }, [searchParams]);

  const validateForm = () => {
    try {
      if (activeTab === 'signin') {
        signInSchema.parse({
          email: formData.email,
          password: formData.password,
        });
      } else {
        signUpSchema.parse(formData);
      }
      setErrors({});
      return true;
    } catch (error) {
      if (error instanceof z.ZodError) {
        const newErrors: Record<string, string> = {};
        error.errors.forEach((err) => {
          if (err.path[0]) {
            newErrors[err.path[0].toString()] = err.message;
          }
        });
        setErrors(newErrors);
      }
      return false;
    }
  };

  const handleResendConfirmation = async () => {
    if (!unconfirmedEmail) return;
    setResendingConfirmation(true);
    try {
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: unconfirmedEmail,
        options: {
          emailRedirectTo: `${authRedirectOrigin()}/auth/callback`,
        },
      });
      if (error) throw error;
      toast.success('Verification email sent', {
        description: `Check ${unconfirmedEmail} (and your junk folder) for the new link. It expires in 1 hour.`,
      });
    } catch (err: any) {
      toast.error('Could not send the verification email', {
        description: /rate limit|too many/i.test(err?.message ?? '')
          ? 'Too many emails were requested just now. Please wait a few minutes and try again.'
          : err?.message || 'Please try again in a few minutes.',
      });
    } finally {
      setResendingConfirmation(false);
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;

    setLoading(true);

    try {
      const { data, error } = await supabase.auth.signInWithPassword({
        email: formData.email.trim(),
        password: formData.password,
      });

      if (error) {
        // Handle specific error cases
        if (error.message.includes('Invalid login credentials')) {
          throw new Error('Invalid email or password. Please check your credentials.');
        } else if (error.message.includes('Email not confirmed')) {
          setUnconfirmedEmail(formData.email.trim().toLowerCase());
          throw new Error('Please verify your email address before signing in. Check your inbox, or use the button below to get a new verification link.');
        } else if (error.message.includes('Too many requests')) {
          throw new Error('Too many login attempts. Please wait a few minutes before trying again.');
        }
        throw error;
      }

      if (!data.user) {
        throw new Error('Authentication failed. Please try again.');
      }

      // Suspension gate + sign-in analytics (migrations 037/038)
      const { data: accountStatus } = await supabase
        .from('users')
        .select('institution_id, is_active')
        .eq('id', data.user.id)
        .maybeSingle();
      if (accountStatus && accountStatus.is_active === false) {
        await supabase.auth.signOut();
        throw new Error('Your account has been deactivated. Please contact your administrator.');
      }
      if (accountStatus?.institution_id) {
        void logSignInEvent(supabase, data.user.id, accountStatus.institution_id);
      }

      let userData = null;
      let userError = null;

      // Try to get user profile
      const profileResult = await supabase
        .from('users')
        .select('role, full_name')
        .eq('id', data.user.id)
        .single();

      userData = profileResult.data;
      userError = profileResult.error;

      // If profile doesn't exist, try to create it from user metadata.
      // Include institution_id to prevent NULL institution -> redirect loop.
      if (userError || !userData) {
        console.log('Profile not found, attempting to create from metadata');

        const role = data.user.user_metadata?.role || 'student';
        const fullName = data.user.user_metadata?.full_name || '';
        const institutionSlug = resolveInstitutionSlug(pathname) || 'gansid';

        // Resolve institution_id from slug
        const { data: instData } = await supabase
          .from('institutions')
          .select('id')
          .eq('slug', institutionSlug)
          .maybeSingle();
        if (!instData?.id) {
          console.error('Could not resolve institution for slug:', institutionSlug);
          userData = { role: role, full_name: fullName };
        } else {
        const institutionId = instData.id;

        const { error: createError } = await supabase
          .from('users')
          .insert([{
            id: data.user.id,
            email: data.user.email || formData.email.trim().toLowerCase(),
            role: role,
            full_name: fullName,
            institution_id: institutionId,
          }]);

        if (createError) {
          if (createError.code === '23505') {
            // Profile exists now (created by trigger), fetch it
            const { data: retryData } = await supabase
              .from('users')
              .select('role, full_name')
              .eq('id', data.user.id)
              .single();
            userData = retryData;
          } else {
            console.error('Profile creation error:', createError);
            userData = { role: role, full_name: fullName };
          }
        } else {
          userData = { role: role, full_name: fullName };
        }
        } // end else (institution resolved)
      }

      const finalRole = normalizeRole(userData?.role || 'student');
      const finalName = userData?.full_name;

      // Dual access (migration 055): signing in on a portal grants membership to it, so a
      // GANSID user who signed in on /scago now gets SCAGO access. Idempotent no-op when
      // they're already a member (e.g. their own institution). Students only — admins are
      // governed by their global role. Non-fatal so a hiccup never blocks sign-in.
      if (!isAdminRole(finalRole)) {
        try {
          await joinInstitution(supabase, resolveInstitutionSlug(pathname) || 'gansid');
        } catch (joinErr) {
          console.error('Institution join on sign-in (non-critical):', joinErr);
        }
      }

      toast.success('Welcome back!', {
        description: `You have successfully signed in${finalName ? `, ${finalName}` : ''}.`,
      });

      // Use replace to avoid back button issues
      router.replace(withInstitutionPath(isAdminRole(finalRole) ? '/admin' : '/student', pathname));
    } catch (err: any) {
      toast.error('Sign in failed', {
        description: err.message || 'Please check your credentials and try again.',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;

    setLoading(true);

    try {
      const currentSlug = resolveInstitutionSlug(pathname) || 'gansid';
      const currentName = branding.name;

      // Dual access (migration 055): if this email already has an account, don't dead-end.
      // A shared Supabase auth namespace means one email = one account across institutions;
      // instead of blocking, guide them to sign in — signing in on this portal grants access.
      const pre = await signupPrecheck(supabase, formData.email.trim().toLowerCase(), currentSlug);
      if (pre.status === 'member') {
        setActiveTab('signin');
        setSignupNotice(`You already have a ${currentName} account — just sign in below.`);
        setErrors({});
        setLoading(false);
        return;
      }
      if (pre.status === 'other_institution') {
        setActiveTab('signin');
        setSignupNotice(
          `Good news — you already have an account with ${pre.primary_name ?? 'another program'}. ` +
            `Just sign in and you'll get access to ${currentName} content too.`
        );
        setErrors({});
        setLoading(false);
        return;
      }

      // Ambassador attribution (migration 068). Read from the cookie the
      // tracked link set; `handle_new_user` resolves it against live codes in
      // THIS institution, so a stale or foreign code just attributes to nobody
      // and never blocks the signup. Omitted entirely when absent.
      const referralCode = getReferralCodeFromCookie();
      // The channel that delivered them (migration 071) rides the same
      // last-touch cookie window; the trigger ignores it unless the code
      // itself resolves, so it can never tag an unattributed account.
      const referralSource = getReferralSourceFromCookie();

      // Profession (migration 069). Zod already rejected an incomplete answer,
      // so this resolves; the guard keeps a blank out of the metadata rather
      // than trusting that.
      const profession = resolveProfession(formData.profession, formData.professionOther);
      if (!profession) {
        setErrors({ professionOther: 'Please enter your profession' });
        setLoading(false);
        return;
      }

      const { data, error } = await supabase.auth.signUp({
        email: formData.email.trim().toLowerCase(),
        password: formData.password,
        options: {
          data: {
            // Signup always creates a learner; instructors/admins are
            // provisioned separately.
            role: 'student',
            full_name: formData.fullName.trim(),
            institution_slug: currentSlug,
            profession,
            // Optional (migration 077) — stored in users.affiliation.
            ...(formData.organization.trim()
              ? { organization: formData.organization.trim() }
              : {}),
            ...(referralCode ? { referral_code: referralCode } : {}),
            ...(referralCode && referralSource.category
              ? { referral_source: referralSource.category }
              : {}),
            ...(referralCode && referralSource.campaign
              ? { referral_campaign: referralSource.campaign }
              : {}),
          },
          emailRedirectTo: `${authRedirectOrigin()}/auth/callback`,
        },
      });

      if (error) {
        if (error.message.includes('User already registered')) {
          throw new Error('An account with this email already exists. Please sign in instead.');
        } else if (error.message.includes('Password')) {
          throw new Error('Password does not meet requirements. Please check the password requirements.');
        }
        throw error;
      }

      if (!data.user) {
        throw new Error('Account creation failed. Please try again.');
      }

      // Fallback duplicate detection: Supabase returns a user with empty identities
      // when the email already belongs to a confirmed account (should be rare — the
      // signup_precheck above normally catches this first). Guide to sign in, don't dead-end.
      if (
        data.user.identities &&
        data.user.identities.length === 0
      ) {
        setActiveTab('signin');
        setSignupNotice(
          `You already have an account with this email. Just sign in and you'll get access to ${currentName} content too.`
        );
        setErrors({});
        setLoading(false);
        return;
      }

      // Ensure a membership row for this portal when the signup auto-confirmed (session
      // present → the client is now authenticated, so the auth.uid()-bound RPC works). If
      // email confirmation is required instead, the membership is created on first sign-in
      // (handleSignIn also calls join_institution). Either way get_my_institution_slugs
      // already unions the user's primary institution, so access is never blocked meanwhile.
      if (data.session) {
        try {
          await joinInstitution(supabase, currentSlug);
        } catch (membershipErr) {
          console.error('Institution membership setup (non-critical):', membershipErr);
        }
      }

      // If session exists (email auto-confirmed), redirect to dashboard
      if (data.session) {
        toast.success('Account created successfully!', {
          description: 'You have been automatically signed in.',
          icon: <CheckCircle2 className="h-5 w-5" />,
          duration: 3000,
        });
        router.replace(withInstitutionPath('/student', pathname));
      } else {
        // Email verification required
        setVerificationEmail(formData.email.trim().toLowerCase());
        setShowVerificationModal(true);
      }
    } catch (err: any) {
      toast.error('Sign up failed', {
        description: err.message || 'Please check your information and try again.',
      });
    } finally {
      setLoading(false);
    }
  };

  const getPasswordStrength = (password: string) => {
    if (!password) return { strength: 0, label: '', color: '', textColor: 'text-slate-600' };
    let strength = 0;
    if (password.length >= 8) strength++;
    if (password.length >= 12) strength++;
    if (/[a-z]/.test(password) && /[A-Z]/.test(password)) strength++;
    if (/\d/.test(password)) strength++;
    if (/[^a-zA-Z\d]/.test(password)) strength++;

    const labels = ['Weak', 'Fair', 'Good', 'Strong', 'Very Strong'];
    const colors = ['bg-red-500', 'bg-orange-500', 'bg-yellow-500', 'bg-green-500', 'bg-emerald-500'];
    const textColors = ['text-red-600', 'text-orange-600', 'text-yellow-600', 'text-green-600', 'text-emerald-600'];

    return {
      strength,
      label: labels[strength - 1] || '',
      color: colors[strength - 1] || 'bg-slate-200',
      textColor: textColors[strength - 1] || 'text-slate-600',
    };
  };

  const passwordStrength = getPasswordStrength(formData.password);

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrors({});

    if (!resetEmail.trim()) {
      setErrors({ resetEmail: 'Please enter your email address' });
      return;
    }

    const emailSchema = z.string().email('Please enter a valid email address');
    try {
      emailSchema.parse(resetEmail.trim());
    } catch (error) {
      if (error instanceof z.ZodError) {
        setErrors({ resetEmail: error.errors[0].message });
      }
      return;
    }

    setResetLoading(true);

    try {
      const { error } = await supabase.auth.resetPasswordForEmail(resetEmail.trim(), {
        redirectTo: `${authRedirectOrigin()}/reset-password`,
      });

      if (error) throw error;

      setResetSent(true);
      toast.success('Password reset email sent!', {
        description: 'Please check your email for instructions to reset your password.',
      });
    } catch (err: any) {
      toast.error('Failed to send reset email', {
        description: err.message || 'Please try again later.',
      });
    } finally {
      setResetLoading(false);
    }
  };

  return (
    <div
      className="min-h-screen flex flex-col selection:bg-red-100 selection:text-red-900"
      /* The login page hardcoded a #2563EB blue throughout, so SCAGO's sign-in
         showed a blue tab and blue links against its red brand. Expose the
         institution accent as CSS variables and drive every accent off them —
         class strings can't hold dynamic values, but arbitrary Tailwind values
         can reference a variable. */
      style={{ ['--brand' as any]: branding.primaryColor, ['--brand-strong' as any]: branding.secondaryColor }}
    >
      <PublicNav transparentInitially={false} />

      {/* items-START, not items-center. This page is embedded in an iframe on the
          SCAGO site, and inside an iframe `100vh` resolves to the IFRAME's height
          — which the host sizes for the much taller landing page. Vertically
          centring therefore pushed the sign-in card thousands of pixels down,
          leaving a blank white screen unless the visitor happened to scroll.
          Anchoring to the top keeps the form visible at any frame height, and
          reads fine on a normal viewport too. */}
      <div className="flex-1 flex items-start justify-center relative overflow-y-auto bg-white pt-16 pb-8">
        {/* Dynamic Background Elements */}
      <div className="absolute inset-0 z-0 overflow-hidden pointer-events-none">
        <div
          className="absolute top-[-10%] right-[-10%] w-[50%] h-[50%] rounded-full blur-[120px] opacity-60"
          style={{ backgroundColor: isScago ? '#E0F2FE' : '#FEF2F2' }}
        />
        <div
          className="absolute bottom-[-10%] left-[-10%] w-[50%] h-[50%] rounded-full blur-[120px] opacity-60"
          style={{ backgroundColor: isScago ? '#F0F9FF' : '#EFF6FF' }}
        />
      </div>

      <div className="w-full max-w-[900px] flex flex-col md:flex-row shadow-[0_32px_64px_-12px_rgba(0,0,0,0.1)] rounded-[2rem] overflow-hidden bg-white/40 backdrop-blur-2xl border border-white/50 m-3 relative z-10">
        {/* Left Side: Brand/Marketing — institution-aware */}
        <div
          className="hidden md:flex flex-col justify-between w-1/2 p-8 text-white relative"
          style={{ background: `linear-gradient(to bottom right, ${branding.primaryColor}, ${branding.secondaryColor})` }}
        >
          <div className="absolute inset-0 bg-grid-white/10 [mask-image:linear-gradient(135deg,white,transparent)] opacity-20" />

          <div className="relative">
            {/* Institution Logo — on a white chip so logos with their own
                (white/opaque) background render correctly on the gradient
                instead of becoming a white block (e.g. the SCAGO logo). */}
            <div className="mb-5">
              <div className="inline-flex items-center justify-center bg-white rounded-2xl p-3 shadow-sm">
                <Image
                  src={branding.logoUrl}
                  alt={`${branding.name} logo`}
                  width={branding.logoDimensions.width}
                  height={branding.logoDimensions.height}
                  className="h-10 w-auto object-contain"
                  priority
                />
              </div>
            </div>
            <h1 className="text-2xl font-black tracking-tight mb-3 leading-tight">
              {branding.programTitle}
            </h1>
            <p className="text-white/80 text-sm leading-relaxed max-w-sm font-medium">
              {branding.description}
            </p>

            {/* Highlight chips */}
            {branding.highlights.length > 0 && (
              <div className="flex flex-wrap gap-2 mt-4">
                {branding.highlights.map((h) => (
                  <span
                    key={h}
                    className="inline-flex items-center px-3 py-1 text-xs font-bold bg-white/20 backdrop-blur-md rounded-full border border-white/20"
                  >
                    {h}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="relative mt-6 space-y-3">
            {branding.features.map((f) => (
              <div key={f.label} className="flex items-center gap-3 text-sm font-bold bg-white/10 backdrop-blur-md p-3 rounded-xl border border-white/10">
                <div className="w-7 h-7 bg-white/20 rounded-full flex items-center justify-center shadow-lg shrink-0">
                  <FeatureIcon icon={f.icon} className="h-3.5 w-3.5 text-white" />
                </div>
                <span>{f.label}</span>
              </div>
            ))}
          </div>

          {/* Contact + copyright */}
          <div className="relative mt-6 space-y-1">
            {branding.contactEmail && (
              <p className="text-[11px] opacity-70 font-bold">
                {branding.contactEmail}
                {branding.contactPhone ? ` | ${branding.contactPhone}` : ''}
              </p>
            )}
            <p className="text-[10px] opacity-50 font-black uppercase tracking-widest leading-tight">
              {branding.copyright}
            </p>
          </div>
        </div>

        {/* Right Side: Form */}
        <div className="flex-1 p-6 md:p-8 bg-white/60 overflow-y-auto max-h-[calc(100vh-6rem)]">
          {/* Mobile header with institution branding */}
          <div className="md:hidden flex items-center gap-3 mb-5">
            <Image
              src={branding.logoUrl}
              alt={`${branding.name} logo`}
              width={branding.logoDimensions.width}
              height={branding.logoDimensions.height}
              className="h-9 w-auto object-contain"
              priority
            />
          </div>

          <div className="mb-5">
            <h2 className="text-2xl font-black text-slate-900 mb-1.5 tracking-tight">
              {activeTab === 'signin' ? 'Welcome Back' : 'Join Our Community'}
            </h2>
            <p className="text-slate-500 text-sm font-medium">
              {activeTab === 'signin'
                ? 'Sign in to access your modules and continue learning.'
                : 'Create your account to start your clinical training journey.'}
            </p>
          </div>

          <Tabs value={activeTab} onValueChange={(v) => { setActiveTab(v as 'signin' | 'signup'); if (v === 'signup') setSignupNotice(null); }} className="w-full">
            <TabsList className="grid w-full grid-cols-2 mb-5 bg-slate-100/50 p-1.5 rounded-xl border border-slate-200">
              <TabsTrigger
                value="signin"
                className="rounded-xl font-bold data-[state=active]:!bg-[var(--brand)] data-[state=active]:!text-white data-[state=active]:shadow-sm transition-all"
              >
                Sign In
              </TabsTrigger>
              <TabsTrigger
                value="signup"
                /* Must carry the same active BACKGROUND as the Sign In trigger.
                   It previously set only `!text-white`, so when Sign Up was the
                   active tab the label rendered white on the default white pill
                   and the text disappeared entirely. */
                className="rounded-xl font-bold data-[state=active]:!bg-[var(--brand)] data-[state=active]:!text-white data-[state=active]:shadow-sm transition-all"
              >
                Sign Up
              </TabsTrigger>
            </TabsList>

            <TabsContent value="signin" className="animate-in fade-in slide-in-from-bottom-4 duration-500 fill-mode-both">
              {signupNotice && (
                <div className="mb-4 flex items-start gap-3 rounded-xl border border-green-200 bg-green-50 p-3.5 animate-in fade-in slide-in-from-top-2 duration-300">
                  <CheckCircle2 className="h-5 w-5 text-green-600 shrink-0 mt-0.5" />
                  <p className="text-sm font-semibold text-green-800 leading-snug">{signupNotice}</p>
                </div>
              )}
              {unconfirmedEmail && (
                <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3.5" role="status">
                  <p className="text-sm font-semibold text-amber-900 leading-snug">
                    Your email address hasn&apos;t been confirmed yet.
                  </p>
                  <p className="mt-1 text-sm text-amber-800 leading-snug">
                    Didn&apos;t get the email, or the link expired? We can send a new one to {unconfirmedEmail}.
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleResendConfirmation}
                    disabled={resendingConfirmation}
                    className="mt-3 h-10 rounded-xl border-amber-300 bg-white font-bold text-amber-900 hover:bg-amber-100"
                  >
                    {resendingConfirmation ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <MailCheck className="mr-2 h-4 w-4" />}
                    Resend verification email
                  </Button>
                </div>
              )}
              <form onSubmit={handleSignIn} className="space-y-4">
                <div className="space-y-1.5">
                  <Label htmlFor="signin-email" className="text-xs font-black uppercase tracking-widest text-slate-400">
                    Email Address
                  </Label>
                  <div className="relative group">
                    <Mail className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[var(--brand)] transition-colors" />
                    <Input
                      id="signin-email"
                      type="email"
                      placeholder={branding.emailPlaceholder}
                      value={formData.email}
                      onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                      className={`pl-12 h-11 bg-white border-slate-200 rounded-xl focus:ring-blue-100 focus:border-[var(--brand)] transition-all font-medium ${errors.email ? 'border-red-500' : ''}`}
                    />
                  </div>
                  {errors.email && <p className="text-xs text-red-500 mt-1 font-bold">{errors.email}</p>}
                </div>

                <div className="space-y-1.5">
                  <div className="flex justify-between items-center">
                    <Label htmlFor="signin-password" className="text-xs font-black uppercase tracking-widest text-slate-400">
                      Password
                    </Label>
                    <button
                      type="button"
                      onClick={() => setShowForgotPassword(true)}
                      className="text-xs font-bold text-[var(--brand)] hover:text-[var(--brand-strong)] transition-colors"
                    >
                      Forgot Password?
                    </button>
                  </div>
                  <div className="relative group">
                    <Lock className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[var(--brand)] transition-colors" />
                    <Input
                      id="signin-password"
                      type="password"
                      placeholder="••••••••"
                      value={formData.password}
                      onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                      className={`pl-12 h-11 bg-white border-slate-200 rounded-xl focus:ring-blue-100 focus:border-[var(--brand)] transition-all font-medium ${errors.password ? 'border-red-500' : ''}`}
                    />
                  </div>
                  {errors.password && <p className="text-xs text-red-500 mt-1 font-bold">{errors.password}</p>}
                </div>

                <Button
                  type="submit"
                  className="w-full h-12 rounded-xl text-md font-bold shadow-xl shadow-blue-100 transition-all hover:scale-[1.02] active:scale-[0.98]"
                  style={{ backgroundColor: branding.accentColor }}
                  disabled={loading}
                >
                  {loading ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : 'Sign In'}
                </Button>
              </form>

              {/* Forgot Password Modal */}
              {showForgotPassword && (
                <div className="mt-6 p-6 bg-blue-50/50 rounded-[2rem] border border-blue-100 backdrop-blur-sm animate-in zoom-in-95 duration-300">
                  {!resetSent ? (
                    <>
                      <h3 className="text-sm font-black text-slate-900 mb-2 uppercase tracking-wider">Reset Password</h3>
                      <p className="text-xs text-slate-600 mb-4 font-medium">
                        Enter your email and we&apos;ll send a secure reset link.
                      </p>
                      <form onSubmit={handleForgotPassword} className="space-y-3">
                        <div className="relative group">
                          <Mail className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                          <Input
                            type="email"
                            placeholder="your@email.com"
                            value={resetEmail}
                            onChange={(e) => setResetEmail(e.target.value)}
                            className={`pl-12 h-12 bg-white border-slate-200 rounded-xl font-medium ${errors.resetEmail ? 'border-red-500' : ''}`}
                          />
                        </div>
                        {errors.resetEmail && <p className="text-xs text-red-500 font-bold">{errors.resetEmail}</p>}
                        <div className="flex gap-2">
                          <Button
                            type="submit"
                            className="flex-1 h-12 text-sm font-bold bg-[var(--brand)] hover:bg-[var(--brand-strong)] rounded-xl"
                            disabled={resetLoading}
                          >
                            {resetLoading ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : 'Send Reset Link'}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            className="h-12 text-sm font-bold text-slate-500 rounded-xl"
                            onClick={() => {
                              setShowForgotPassword(false);
                              setResetEmail('');
                              setResetSent(false);
                              setErrors({});
                            }}
                          >
                            Cancel
                          </Button>
                        </div>
                      </form>
                    </>
                  ) : (
                    <div className="text-center">
                      <div className="w-12 h-12 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
                        <CheckCircle2 className="h-6 w-6 text-green-600" />
                      </div>
                      <h3 className="text-sm font-black text-slate-900 mb-1 uppercase tracking-wider">Check Your Inbox</h3>
                      <p className="text-xs text-slate-600 mb-4 font-medium leading-relaxed">
                        We&apos;ve sent a secure password reset link to <br /><strong className="text-slate-900">{resetEmail}</strong>
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full h-12 text-sm font-bold border-slate-200 rounded-xl"
                        onClick={() => {
                          setShowForgotPassword(false);
                          setResetEmail('');
                          setResetSent(false);
                        }}
                      >
                        Return to Sign In
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </TabsContent>

            <TabsContent value="signup" className="animate-in fade-in slide-in-from-bottom-4 duration-500 fill-mode-both">
              <form onSubmit={handleSignUp} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="signup-name" className="text-xs font-black uppercase tracking-widest text-slate-400">Full Name</Label>
                  <div className="relative group">
                    <User className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[#DC2626] transition-colors" />
                    <Input
                      id="signup-name"
                      value={formData.fullName}
                      onChange={(e) => setFormData({ ...formData, fullName: e.target.value })}
                      className={`pl-11 h-11 bg-white border-slate-200 rounded-xl font-medium focus:ring-red-100 focus:border-[#DC2626] ${errors.fullName ? 'border-red-500' : ''}`}
                      placeholder="Dr. John Doe"
                    />
                  </div>
                  {errors.fullName && <p className="text-xs text-red-500 mt-1 font-bold">{errors.fullName}</p>}
                </div>

                {/* Profession — required. Drives the "who did we reach" reporting
                    that regional outreach is evaluated on. */}
                <div className="space-y-1.5">
                  <Label htmlFor="signup-profession" className="text-xs font-black uppercase tracking-widest text-slate-400">I am a</Label>
                  <Select
                    value={formData.profession}
                    onValueChange={(v) =>
                      setFormData({
                        ...formData,
                        profession: v,
                        // Drop any text typed under "Other" when moving to a preset,
                        // so a stale value can never be submitted.
                        professionOther: v === PROFESSION_OTHER_VALUE ? formData.professionOther : '',
                      })
                    }
                  >
                    <SelectTrigger
                      id="signup-profession"
                      className={`h-11 bg-white border-slate-200 rounded-xl font-bold focus:ring-red-100 focus:border-[#DC2626] ${errors.profession ? 'border-red-500' : ''}`}
                    >
                      <SelectValue placeholder="Select your profession" />
                    </SelectTrigger>
                    <SelectContent>
                      {PROFESSION_SELECT_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value} className="font-bold">
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {errors.profession && <p className="text-xs text-red-500 mt-1 font-bold">{errors.profession}</p>}
                </div>

                {formData.profession === PROFESSION_OTHER_VALUE && (
                  <div className="space-y-1.5 animate-in fade-in slide-in-from-top-2 duration-300">
                    <Label htmlFor="signup-profession-other" className="text-xs font-black uppercase tracking-widest text-slate-400">Your profession</Label>
                    <div className="relative group">
                      <Stethoscope className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[#DC2626] transition-colors" />
                      <Input
                        id="signup-profession-other"
                        value={formData.professionOther}
                        maxLength={MAX_PROFESSION_LENGTH}
                        onChange={(e) => setFormData({ ...formData, professionOther: e.target.value })}
                        className={`pl-11 h-11 bg-white border-slate-200 rounded-xl font-medium focus:ring-red-100 focus:border-[#DC2626] ${errors.professionOther ? 'border-red-500' : ''}`}
                        placeholder="e.g. Community health worker"
                      />
                    </div>
                    {errors.professionOther && <p className="text-xs text-red-500 mt-1 font-bold">{errors.professionOther}</p>}
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="signup-organization" className="text-xs font-black uppercase tracking-widest text-slate-400">
                    Organization <span className="normal-case tracking-normal font-medium text-slate-400">(optional)</span>
                  </Label>
                  <div className="relative group">
                    <Building2 className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[#DC2626] transition-colors" />
                    <Input
                      id="signup-organization"
                      value={formData.organization}
                      maxLength={120}
                      autoComplete="organization"
                      onChange={(e) => setFormData({ ...formData, organization: e.target.value })}
                      className={`pl-11 h-11 bg-white border-slate-200 rounded-xl font-medium focus:ring-red-100 focus:border-[#DC2626] ${errors.organization ? 'border-red-500' : ''}`}
                      placeholder="e.g. your hospital, clinic or health centre"
                    />
                  </div>
                  {errors.organization && <p className="text-xs text-red-500 mt-1 font-bold">{errors.organization}</p>}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="signup-email" className="text-xs font-black uppercase tracking-widest text-slate-400">Email Address</Label>
                  <div className="relative group">
                    <Mail className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[#DC2626]" />
                    <Input
                      id="signup-email"
                      type="email"
                      value={formData.email}
                      onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                      className={`pl-11 h-11 bg-white border-slate-200 rounded-xl font-medium focus:ring-red-100 focus:border-[#DC2626] ${errors.email ? 'border-red-500' : ''}`}
                      placeholder={branding.emailPlaceholder}
                    />
                  </div>
                  {errors.email && <p className="text-xs text-red-500 mt-1 font-bold">{errors.email}</p>}
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="signup-password" className="text-xs font-black uppercase tracking-widest text-slate-400">Password</Label>
                  <div className="relative group">
                    <Lock className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 group-focus-within:text-[#DC2626]" />
                    <Input
                      id="signup-password"
                      type="password"
                      value={formData.password}
                      onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                      className={`pl-11 h-11 bg-white border-slate-200 rounded-xl font-medium focus:ring-red-100 focus:border-[#DC2626] ${errors.password ? 'border-red-500' : ''}`}
                      placeholder="••••••••"
                    />
                  </div>
                  {errors.password && <p className="text-xs text-red-500 mt-1 font-bold">{errors.password}</p>}

                  {/* Password Requirements Display */}
                  <div className="mt-2 p-3 bg-slate-50/50 rounded-xl border border-slate-100">
                    <p className="text-[10px] font-black text-[#0F172A] mb-2 uppercase tracking-widest">Security Requirements:</p>
                    <ul className="grid grid-cols-2 gap-1.5 text-[11px] font-bold text-orange-600">
                      <li className={`flex items-center gap-2 ${formData.password.length >= 8 ? 'text-green-600' : ''}`}>
                        {formData.password.length >= 8 ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <div className="w-1.5 h-1.5 rounded-full bg-slate-300 ml-1 mr-1" />
                        )}
                        <span>8+ Characters</span>
                      </li>
                      <li className={`flex items-center gap-2 ${/[A-Z]/.test(formData.password) ? 'text-green-600' : ''}`}>
                        {/[A-Z]/.test(formData.password) ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <div className="w-1.5 h-1.5 rounded-full bg-slate-300 ml-1 mr-1" />
                        )}
                        <span>Uppercase</span>
                      </li>
                      <li className={`flex items-center gap-2 ${/[0-9]/.test(formData.password) ? 'text-green-600' : ''}`}>
                        {/[0-9]/.test(formData.password) ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <div className="w-1.5 h-1.5 rounded-full bg-slate-300 ml-1 mr-1" />
                        )}
                        <span>Number</span>
                      </li>
                      <li className={`flex items-center gap-2 ${/[a-z]/.test(formData.password) ? 'text-green-600' : ''}`}>
                        {/[a-z]/.test(formData.password) ? (
                          <CheckCircle2 className="h-3.5 w-3.5" />
                        ) : (
                          <div className="w-1.5 h-1.5 rounded-full bg-slate-300 ml-1 mr-1" />
                        )}
                        <span>Lowercase</span>
                      </li>
                    </ul>
                  </div>
                </div>

                {referralPartner && (
                  <p className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs leading-relaxed text-slate-600">
                    You&apos;re signing up through <span className="font-bold text-slate-800">{referralPartner}</span>.
                    By creating your account, you agree that we share your name, email, profession,
                    organization and progress in the program with {referralPartner}, including when you
                    complete it (for example, so they can thank you with a gift card).
                  </p>
                )}

                <Button
                  type="submit"
                  className="w-full h-12 rounded-xl font-black uppercase tracking-widest shadow-xl shadow-red-100 mt-2 transition-all hover:scale-[1.02] active:scale-[0.98]"
                  style={{ backgroundColor: branding.secondaryColor }}
                  disabled={loading}
                >
                  {loading ? <Loader2 className="mr-2 h-5 w-5 animate-spin" /> : 'Create Account'}
                </Button>
              </form>
            </TabsContent>
          </Tabs>
        </div>
      </div>
      </div>

      {/* Email Verification Modal */}
      <Dialog open={showVerificationModal} onOpenChange={setShowVerificationModal}>
        <DialogContent className="sm:max-w-md rounded-2xl border-0 shadow-2xl p-0 overflow-hidden [&>button]:text-white [&>button]:hover:text-white/80">
          <div
            className="px-8 pt-8 pb-6 text-center"
            style={{ background: `linear-gradient(to bottom right, ${branding.primaryColor}, ${branding.secondaryColor})` }}
          >
            <div className="w-16 h-16 bg-white/20 backdrop-blur-md rounded-2xl flex items-center justify-center mx-auto mb-4 border border-white/30 shadow-lg">
              <MailCheck className="h-8 w-8 text-white" />
            </div>
            <DialogTitle className="text-2xl font-black text-white tracking-tight">
              Check Your Email
            </DialogTitle>
            <p className="text-white/80 text-sm font-medium mt-2">
              Your account has been created successfully!
            </p>
          </div>

          <div className="px-8 pb-8 pt-6 space-y-5">
            <div className="bg-slate-50 rounded-xl p-4 border border-slate-100">
              <p className="text-sm text-slate-700 font-medium leading-relaxed">
                We&apos;ve sent a verification link to:
              </p>
              <p className="text-sm font-black text-slate-900 mt-1 break-all">
                {verificationEmail}
              </p>
            </div>

            <div className="space-y-2.5 text-sm text-slate-600">
              <div className="flex items-start gap-3">
                <div
                  className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 mt-0.5"
                  style={{ backgroundColor: `${branding.secondaryColor}20` }}
                >
                  <span className="text-xs font-black" style={{ color: branding.secondaryColor }}>1</span>
                </div>
                <p className="font-medium">Open the email and click the verification link</p>
              </div>
              <div className="flex items-start gap-3">
                <div
                  className="w-6 h-6 rounded-full flex items-center justify-center shrink-0 mt-0.5"
                  style={{ backgroundColor: `${branding.secondaryColor}20` }}
                >
                  <span className="text-xs font-black" style={{ color: branding.secondaryColor }}>2</span>
                </div>
                <p className="font-medium">Return here and sign in with your credentials</p>
              </div>
            </div>

            <p className="text-xs text-slate-400 font-medium text-center">
              Don&apos;t see the email? Check your spam or junk folder.
            </p>

            <Button
              onClick={() => {
                setShowVerificationModal(false);
                setActiveTab('signin');
                setFormData({
                  email: verificationEmail,
                  password: '',
                  fullName: '',
                  profession: '',
                  professionOther: '',
                  organization: '',
                });
              }}
              className="w-full h-12 rounded-xl font-bold text-md shadow-xl shadow-blue-100 transition-all hover:scale-[1.02] active:scale-[0.98] gap-2"
              style={{ backgroundColor: branding.accentColor }}
            >
              Got It — Sign In
              <ArrowRight className="h-4 w-4" />
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Where auth email links (confirm, resend, reset) bring the learner back to:
 * the domain they are on right now. Each portal lives on its own domain (SCAGO
 * on learn.sicklecellanemia.ca, GANSID on org-lms.netlify.app), and the PKCE
 * code in the link can only be exchanged in the browser + domain that asked for
 * it — a single NEXT_PUBLIC_SITE_URL sent GANSID learners to the SCAGO domain,
 * where the link could never complete.
 */
function authRedirectOrigin(): string {
  return window.location.origin;
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen flex items-center justify-center bg-white"><Loader2 className="h-8 w-8 animate-spin text-[#DC2626]" /></div>}>
      <LoginContent />
    </Suspense>
  );
}
