import { Trans, useLingui } from "@lingui/react/macro";
import type { VoiceCatalogEntry, VoiceCredential, VoiceDraftField } from "@rakazo/contracts";
import {
  DEFAULT_COMPATIBLE_STT_MODEL,
  DEFAULT_COMPATIBLE_TTS_MODEL,
  MAX_TRANSCRIPTION_VOCABULARY_LENGTH,
  savedVoiceTranscriptionVocabulary,
} from "@rakazo/contracts";
import { Field, FieldLabel, Input } from "@rakazo/ui-web";
import type { MutableRefObject } from "react";
import { useId } from "react";

interface SelfHostedVoiceFieldsProps {
  selected: VoiceCatalogEntry;
  credential: VoiceCredential | undefined;
  baseUrl: string;
  ttsModel: string;
  sttModel: string;
  transcriptionVocabulary: string | undefined;
  sttBaseUrl: string;
  sttApiKey: string;
  edited: MutableRefObject<Set<VoiceDraftField>>;
  onTtsModelChange: (value: string) => void;
  onSttModelChange: (value: string) => void;
  onTranscriptionVocabularyChange: (value: string) => void;
  onSttBaseUrlChange: (value: string) => void;
  onSttApiKeyChange: (value: string) => void;
}

/** Optional model and separate transcription endpoint fields for a self-hosted voice server. */
export function SelfHostedVoiceFields({
  selected,
  credential,
  baseUrl,
  ttsModel,
  sttModel,
  transcriptionVocabulary,
  sttBaseUrl,
  sttApiKey,
  edited,
  onTtsModelChange,
  onSttModelChange,
  onTranscriptionVocabularyChange,
  onSttBaseUrlChange,
  onSttApiKeyChange,
}: SelfHostedVoiceFieldsProps) {
  const { t } = useLingui();
  const ttsModelId = useId();
  const sttModelId = useId();
  const transcriptionVocabularyId = useId();
  const sttBaseUrlId = useId();
  const sttApiKeyId = useId();

  return (
    <>
      <Field className="mt-5">
        <FieldLabel htmlFor={ttsModelId}>
          <Trans>Speech model</Trans>
        </FieldLabel>
        <Input
          id={ttsModelId}
          autoComplete="off"
          spellCheck={false}
          value={ttsModel}
          maxLength={200}
          onChange={(event) => {
            edited.current.add("ttsModel");
            onTtsModelChange(event.target.value);
          }}
          placeholder={DEFAULT_COMPATIBLE_TTS_MODEL}
        />
      </Field>
      <Field className="mt-5">
        <FieldLabel htmlFor={sttModelId}>
          <Trans>Transcription model</Trans>
        </FieldLabel>
        <Input
          id={sttModelId}
          autoComplete="off"
          spellCheck={false}
          value={sttModel}
          maxLength={200}
          onChange={(event) => {
            edited.current.add("sttModel");
            onSttModelChange(event.target.value);
          }}
          placeholder={DEFAULT_COMPATIBLE_STT_MODEL}
        />
      </Field>
      {selected.transcriptionVocabulary ? (
        <Field className="mt-5">
          <FieldLabel htmlFor={transcriptionVocabularyId}>
            <Trans>Transcription vocabulary</Trans>
          </FieldLabel>
          <Input
            id={transcriptionVocabularyId}
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_TRANSCRIPTION_VOCABULARY_LENGTH}
            placeholder={t`Names and terms (optional)`}
            value={
              transcriptionVocabulary ??
              savedVoiceTranscriptionVocabulary(credential, baseUrl, sttBaseUrl)
            }
            onChange={(event) => {
              edited.current.add("transcriptionVocabulary");
              edited.current.add("baseUrl");
              edited.current.add("sttBaseUrl");
              onTranscriptionVocabularyChange(event.target.value);
            }}
          />
        </Field>
      ) : null}
      <Field className="mt-5">
        <FieldLabel htmlFor={sttBaseUrlId}>
          <Trans>Transcription server URL</Trans>
        </FieldLabel>
        <Input
          id={sttBaseUrlId}
          type="url"
          autoComplete="off"
          spellCheck={false}
          value={sttBaseUrl}
          onChange={(event) => {
            edited.current.add("sttBaseUrl");
            onSttBaseUrlChange(event.target.value);
          }}
          placeholder={baseUrl.trim() || "http://192.168.1.10:8880/v1"}
        />
      </Field>
      {sttBaseUrl.trim() ? (
        <Field className="mt-5">
          <FieldLabel htmlFor={sttApiKeyId}>
            <Trans>Transcription API key</Trans>
          </FieldLabel>
          <Input
            id={sttApiKeyId}
            type="password"
            autoComplete="new-password"
            value={sttApiKey}
            onChange={(event) => {
              // The key belongs to this address, so a refresh must not swap it.
              edited.current.add("sttBaseUrl");
              onSttApiKeyChange(event.target.value);
            }}
            placeholder={t`Optional`}
          />
        </Field>
      ) : null}
    </>
  );
}
