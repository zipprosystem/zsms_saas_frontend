"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { useTranslations } from "next-intl";
import { CloseIcon } from "@/components/icons/CloseIcon";
import { UploadIcon } from "@/components/icons/UploadIcon";
import { uploadFile, type AttachedFile, type FileUploadPurpose } from "@/lib/files/filesApi";
import type { FileValidation } from "@/lib/files/fileValidation";
import { processSignatureImage } from "@/lib/files/signatureImage";
import { useFileImageUrl } from "@/lib/files/useFileImageUrl";

/**
 * Signature variant of AvatarUploadField (Staff Details, next to the
 * passport). The picked image is cleaned in the browser first
 * (signatureImage.ts: light paper → transparent, trimmed to the ink,
 * size-capped PNG), and that PNG is what's uploaded, through the same
 * uploadFile() as every attachment.
 *
 * Two size checks: the picked image against `validate` (a phone photo
 * can be several MB, so the original's limit is looser), and the cleaned
 * PNG against `validateCleaned`, the purpose's real upload limit.
 *
 * The preview is a wide box showing the cleaned PNG: a local object URL
 * right after picking, the saved file's signed URL on edit/resume. Its
 * background is white in both themes on purpose: the signature prints on
 * white report paper, and dark ink on a transparent PNG would vanish on
 * the dark theme's surface (the same exception as the logo tile on the
 * auth screens).
 */
export function SignatureUploadField({
  label,
  chooseLabel,
  validate,
  validationMessages,
  validateCleaned,
  cleanedTooLargeMessage,
  value,
  onChange,
  purpose = "staff_signature",
}: {
  label: string;
  chooseLabel: string;
  /** The picked original (type + its own, looser size limit). */
  validate: (file: File) => FileValidation;
  validationMessages: { unsupportedType: string; tooLarge: string };
  /** The cleaned PNG that's uploaded: the purpose's upload limit. */
  validateCleaned: (file: File) => FileValidation;
  cleanedTooLargeMessage: string;
  value: AttachedFile | null;
  onChange: (file: AttachedFile | null) => void;
  purpose?: FileUploadPurpose;
}) {
  const t = useTranslations();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"processing" | "uploading" | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [failedSavedUrl, setFailedSavedUrl] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const savedUrl = useFileImageUrl(previewUrl ? null : value?.file_id);
  const imageUrl = previewUrl ?? (savedUrl && savedUrl !== failedSavedUrl ? savedUrl : null);

  // Revoke on replace and on unmount, so the object URL doesn't hold its Blob for the page's lifetime.
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  const handleFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    const validation = validate(file);
    if (!validation.ok) {
      setError(validationMessages[validation.reason]);
      return;
    }

    setError(null);
    setBusy("processing");
    const processed = await processSignatureImage(file);
    if (!processed.ok) {
      setBusy(null);
      setError(t(processed.reason === "noInk" ? "files.signature.noInk" : "files.signature.unreadable"));
      return;
    }
    // The cleaned PNG is what's uploaded: it must pass the purpose's upload limit.
    const cleanedValidation = validateCleaned(processed.file);
    if (!cleanedValidation.ok) {
      setBusy(null);
      setError(cleanedValidation.reason === "tooLarge" ? cleanedTooLargeMessage : validationMessages.unsupportedType);
      return;
    }

    setPreviewUrl((current) => {
      if (current) URL.revokeObjectURL(current);
      return URL.createObjectURL(processed.file);
    });
    setBusy("uploading");
    const result = await uploadFile(processed.file, purpose);
    setBusy(null);

    if (result.ok) {
      onChange(result.data);
      return;
    }
    setError(
      result.kind === "devBypassUnavailable"
        ? t("setup.crudScreen.errors.devBypassUnavailable")
        : ("message" in result && result.message) || t("files.uploadFailed"),
    );
  };

  const handleRemove = () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setError(null);
    onChange(null);
  };

  const busyLabel = busy === "processing" ? t("files.signature.processing") : busy === "uploading" ? t("files.uploading") : null;

  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-text-primary">{label}</span>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={busy !== null}
          aria-label={value ? t("files.change") : chooseLabel}
          // White on purpose (see above): how the signature looks on the printed report.
          className="flex h-20 w-full shrink-0 items-center justify-center overflow-hidden rounded-md border border-dashed border-border bg-white p-2 text-text-muted transition-colors hover:border-accent hover:text-accent disabled:cursor-wait disabled:opacity-60 sm:w-56"
        >
          {imageUrl && (value || previewUrl) ? (
            // eslint-disable-next-line @next/next/no-img-element -- a local object URL or short-lived signed URL, not an optimizable static asset
            <img
              src={imageUrl}
              alt={t("files.signature.previewAlt")}
              onError={() => {
                if (imageUrl === savedUrl) setFailedSavedUrl(imageUrl);
              }}
              className="max-h-full max-w-full object-contain"
            />
          ) : (
            <UploadIcon className="h-6 w-6" />
          )}
        </button>
        <div className="flex flex-col gap-1">
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy !== null}
              className="text-sm font-semibold text-accent hover:underline disabled:cursor-wait disabled:opacity-60"
            >
              {busyLabel ?? (value ? t("files.change") : chooseLabel)}
            </button>
            {value && busy === null ? (
              <button
                type="button"
                onClick={handleRemove}
                className="flex items-center gap-1 text-sm font-semibold text-error hover:underline"
              >
                <CloseIcon className="h-3.5 w-3.5" />
                {t("common.delete")}
              </button>
            ) : null}
          </div>
          <p className="text-xs text-text-muted">{t("files.signature.help")}</p>
          {error ? <p className="text-sm text-error">{error}</p> : null}
        </div>
      </div>
      <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp" className="hidden" onChange={handleFileSelect} />
    </div>
  );
}
