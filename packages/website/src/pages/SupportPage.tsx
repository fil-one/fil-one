import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DOCS_URL } from '@filone/shared';
import type { SupportCategory } from '@filone/shared';
import { z } from 'zod';

import { PageLayout } from '../components/PageLayout.js';
import { Accordion, type AccordionItem } from '../components/Accordion';
import { Button } from '../components/Button';
import { Card } from '../components/Card';
import { FormField } from '../components/FormField';
import { Heading } from '../components/Heading/Heading';
import { InfoAside } from '../components/InfoAside';
import { Input } from '../components/Input';
import { Link } from '../components/Link';
import { RadioOption } from '../components/RadioOption';
import { ReportBugDialog } from '../components/ReportBugDialog';
import { Skeleton } from '../components/Skeleton';
import { Textarea } from '../components/TextArea';
import { useToast } from '../components/Toast';
import { getMe } from '../lib/api.js';
import { submitSupportForm } from '../lib/console-forms.js';
import { queryKeys, ME_STALE_TIME } from '../lib/query-client.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Longer than the default: the message names an address to read or click. */
const SEND_FAILED_TOAST_DURATION_MS = 12_000;

const CATEGORY_OPTIONS = [
  { label: 'Product issue', value: 'PRODUCT_ISSUE' },
  { label: 'Billing issue', value: 'BILLING_ISSUE' },
  { label: 'General inquiry', value: 'GENERAL_INQUIRY' },
  { label: 'Feature request', value: 'FEATURE_REQUEST' },
] as const satisfies readonly { label: string; value: SupportCategory }[];

const FAQ_ITEMS: AccordionItem[] = [
  {
    title: 'Can I make a bucket public?',
    content:
      'Public buckets are not currently supported. To share individual files, you can generate a presigned URL from the dashboard or via the S3 API. This gives time-limited access to a specific object without making the entire bucket public.',
  },
  {
    title: 'Are there any hidden fees on top of the storage price?',
    content:
      'No. Fil One charges a flat rate per TB stored per month with no egress penalties, no API request charges, and no retrieval penalties. What you see is what you pay.',
  },
  {
    title: 'How do I migrate from Storacha or another S3-compatible provider?',
    // Each region has its own endpoint, so the answer links to the list rather than naming one.
    content: (
      <>
        Fil One is S3-compatible, so tools like rclone work out of the box. Point rclone at your
        bucket&apos;s{' '}
        <Link href={`${DOCS_URL}/sdk/overview#connection-details`} variant="accent">
          region endpoint
        </Link>{' '}
        with your Fil One credentials and sync your data across. If you need help with a larger
        migration, reach out and we&apos;ll guide you through it.
      </>
    ),
  },
  {
    title: 'Can I pay with FIL tokens?',
    content:
      'Not currently. Billing is in USD. If paying in FIL is a hard requirement, get in touch and we can explore options depending on your storage volume.',
  },
];

interface SupportFormErrors {
  email?: string;
  category?: string;
  message?: string;
}

/** What is missing from the form, by field. Empty when it can be sent. */
function getSupportFormErrors(fields: {
  needsEmail: boolean;
  email: string;
  category: string;
  message: string;
}): SupportFormErrors {
  const errors: SupportFormErrors = {};
  // The form sets noValidate, so the browser's own check of type="email" never runs.
  if (fields.needsEmail && !fields.email.trim()) errors.email = 'Enter an email address.';
  else if (fields.needsEmail && !z.email().safeParse(fields.email.trim()).success)
    errors.email = 'Enter a valid email address.';
  if (!fields.category) errors.category = 'Choose a category.';
  if (!fields.message.trim()) errors.message = 'Tell us how we can help.';
  return errors;
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export function SupportPage() {
  const { toast } = useToast();
  // Who is asking comes from the session rather than the form, and every
  // account that reaches this page has a verified address.
  //
  // The app still renders when `/me` fails, and an outage is when people come
  // here. Without a profile the page cannot show where we will reply, so the
  // form asks, rather than leaving Send disabled. The form posts to the same
  // API, so an outage can stop it too: a failed send names our email address.
  //
  // The fallback keys on `/me` having failed at least once, not on the
  // current status: a query with no data refetches on window focus, and each
  // refetch returns it to pending, which would hide the email field mid-typing.
  const {
    data: me,
    isPending,
    errorUpdateCount,
  } = useQuery({
    queryKey: queryKeys.me,
    queryFn: () => getMe(),
    staleTime: ME_STALE_TIME,
  });
  const profileUnavailable = me === undefined && errorUpdateCount > 0;
  const meLoading = isPending && !profileUnavailable;

  // Contact form state
  const [formEmail, setFormEmail] = useState('');
  const [formCategory, setFormCategory] = useState<SupportCategory | ''>('');
  const [formMessage, setFormMessage] = useState('');
  const [errors, setErrors] = useState<SupportFormErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [reportBugOpen, setReportBugOpen] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting || meLoading) return;
    const nextErrors = getSupportFormErrors({
      needsEmail: profileUnavailable,
      email: formEmail,
      category: formCategory,
      message: formMessage,
    });
    setErrors(nextErrors);
    // getSupportFormErrors reports a missing category; the second check tells
    // the compiler one is chosen.
    if (Object.keys(nextErrors).length > 0 || !formCategory) return;
    setSubmitting(true);
    try {
      // The API takes the name, address and organization from the session, and
      // adds an address typed here to the note.
      await submitSupportForm({
        ...(profileUnavailable ? { email: formEmail.trim() } : {}),
        categories: [formCategory],
        message: formMessage.trim(),
      });
      setFormEmail('');
      setFormCategory('');
      setFormMessage('');
      toast.success("Message sent. We'll get back to you within 1 business day.");
    } catch {
      toast.error(
        <>
          Failed to send message. Please try again, or email{' '}
          <Link href="mailto:support@filone.com" variant="accent">
            support@filone.com
          </Link>
          .
        </>,
        { duration: SEND_FAILED_TOAST_DURATION_MS },
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <PageLayout
      title="Support"
      headingId="support-heading"
      description="We typically respond within 1 business day"
    >
      {/* Two columns once both fit beside the app sidebar; stacked below that, as on Create bucket */}
      <div className="flex flex-col gap-6 pb-12 xl:flex-row xl:gap-10">
        <div className="flex w-full max-w-[520px] shrink-0 flex-col gap-8">
          <Card>
            {/* noValidate: the browser's own bubbles do not match the console,
                so each field shows its error under itself instead. */}
            <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-5">
              {profileUnavailable && (
                <FormField
                  label="Email"
                  htmlFor="support-email"
                  error={errors.email}
                  description="We couldn't load your account, so tell us where to reply."
                >
                  <Input
                    id="support-email"
                    type="email"
                    value={formEmail}
                    invalid={!!errors.email}
                    onChange={(value) => {
                      setFormEmail(value);
                      setErrors((current) => ({ ...current, email: undefined }));
                    }}
                    placeholder="you@example.com"
                  />
                </FormField>
              )}

              <FormField label="Category" error={errors.category}>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {CATEGORY_OPTIONS.map((option) => (
                    <RadioOption
                      key={option.value}
                      name="category"
                      value={option.value}
                      checked={formCategory === option.value}
                      onChange={() => {
                        setFormCategory(option.value);
                        setErrors((current) => ({ ...current, category: undefined }));
                      }}
                    >
                      {option.label}
                    </RadioOption>
                  ))}
                </div>
              </FormField>

              <FormField label="Message" htmlFor="support-message" error={errors.message}>
                <Textarea
                  id="support-message"
                  value={formMessage}
                  invalid={!!errors.message}
                  onChange={(value) => {
                    setFormMessage(value);
                    setErrors((current) => ({ ...current, message: undefined }));
                  }}
                  placeholder="How can we help?"
                  rows={4}
                  maxLength={10000}
                />
              </FormField>

              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                {/* While `/me` has neither answered nor failed for this org, which
                    in practice is right after an org switch clears the cache. A
                    failed fetch goes straight to the email fallback instead. */}
                {meLoading && <Skeleton className="h-4 w-48 max-w-full" />}
                {me?.email && (
                  <p className="min-w-0 text-xs break-words text-(--color-paragraph-text-subtle)">
                    We&apos;ll reply to{' '}
                    <span className="font-medium text-(--color-paragraph-text)">{me.email}</span>
                  </p>
                )}
                {/* ml-auto keeps the button on the right when there is no reply line */}
                <Button
                  className="sm:ml-auto"
                  id="support-submit-button"
                  variant="primary"
                  type="submit"
                  disabled={meLoading}
                  loading={submitting}
                  loadingLabel="Sending message"
                >
                  Send message
                </Button>
              </div>
            </form>
          </Card>

          <section aria-labelledby="support-faq-heading">
            <Heading tag="h2" size="sm" id="support-faq-heading" className="mb-3">
              Common questions
            </Heading>
            <Accordion items={FAQ_ITEMS} />
          </section>
        </div>

        <InfoAside
          title="More help"
          items={[
            {
              title: 'Documentation',
              description: (
                <>
                  Guides for buckets, API keys, and S3 clients.{' '}
                  <Link href={DOCS_URL} variant="accent">
                    Read the docs
                  </Link>
                </>
              ),
            },
            {
              title: 'Found a bug?',
              description: (
                <>
                  Tell us what went wrong and we&apos;ll look into it.{' '}
                  <button
                    type="button"
                    onClick={() => setReportBugOpen(true)}
                    className="font-medium text-brand-600 hover:underline focus-visible:brand-outline"
                  >
                    Report a bug
                  </button>
                </>
              ),
            },
          ]}
        />
      </div>
      <ReportBugDialog open={reportBugOpen} onClose={() => setReportBugOpen(false)} />
    </PageLayout>
  );
}
