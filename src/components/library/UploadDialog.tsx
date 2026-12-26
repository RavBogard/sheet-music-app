"use client"

import { useState, useRef, useCallback, useEffect, useMemo } from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Upload, FileUp, X, Loader2, CheckCircle, Music, ListPlus } from "lucide-react"
import { useAuth } from "@/lib/auth-context"
import { apiFetch } from "@/lib/api-client"
import { useQueryClient } from "@tanstack/react-query"
import { broadcastCacheInvalidation } from "@/lib/library-cache"
import { toast } from "sonner"
import { useOrg } from "@/lib/org/org-context"
import { coreSectionLabel } from "@/lib/songs/picker-scope"
import { isBandTenant } from "@/lib/org/vocab"
import { useT } from "@/i18n/client"
import { useFormat } from "@/i18n/format-client"
import { interpolateNodes } from "@/components/i18n/interpolate-nodes"
import { isAudioFile, AUDIO_ACCEPT, MAX_RECORDING_BYTES, MAX_RECORDING_MB } from "@/lib/recordings/upload-policy"
import { uploadRecording } from "@/lib/recordings/recordings-client"
import { RecordingSongPicker, type PickedSong } from "./RecordingSongPicker"

// Charts, plus audio: an audio file becomes a recording of a song (asked below).
const ACCEPTED_TYPES = `.pdf,.xml,.musicxml,.mxl,.mscz,.mscx,.txt,${AUDIO_ACCEPT}`
const MAX_SIZE_MB = 25

const KEY_OPTIONS = [
    '', 'C', 'C#', 'Db', 'D', 'D#', 'Eb', 'E', 'F',
    'F#', 'Gb', 'G', 'G#', 'Ab', 'A', 'A#', 'Bb', 'B',
    'Cm', 'C#m', 'Dm', 'D#m', 'Ebm', 'Em', 'Fm',
    'F#m', 'Gm', 'G#m', 'Am', 'A#m', 'Bbm', 'Bm',
]

import { type Setlist } from "@/lib/setlist-firebase"
import { splitPublicSetlists } from "@/components/performance/public-setlist-order"

interface UploadDialogProps {
    onUploadComplete?: (fileId: string, title: string) => void
    setlists?: Setlist[]
    onAddToSetlist?: (setId: string, files: { id: string, name: string, mimeType: string, metadata?: any }[]) => void
}

import { VisuallyHidden } from '@radix-ui/react-visually-hidden'
import { DialogDescription } from '@radix-ui/react-dialog'

export function UploadDialog({ onUploadComplete, setlists = [], onAddToSetlist }: UploadDialogProps) {
    const { user } = useAuth()
    const org = useOrg()
    const t = useT()
    const fmt = useFormat()
    const queryClient = useQueryClient()
    const [open, setOpen] = useState(false)
    const [file, setFile] = useState<File | null>(null)
    const [title, setTitle] = useState("")
    const [key, setKey] = useState("")
    const [bpm, setBpm] = useState("")
    const [tags, setTags] = useState("")
    const [collection, setCollection] = useState("uploads")
    const [selectedSetlistId, setSelectedSetlistId] = useState("")
    const [uploading, setUploading] = useState(false)
    const [success, setSuccess] = useState(false)
    // The uploaded file, kept for the success screen's "Add to <next service>".
    const [uploaded, setUploaded] = useState<{ id: string, name: string, mimeType: string, metadata?: { key: string } } | null>(null)
    // Audio branch: the song this recording is of, upload progress, and the error.
    const [recordingSong, setRecordingSong] = useState<PickedSong | null>(null)
    const [progress, setProgress] = useState<number | null>(null)
    const [audioError, setAudioError] = useState<string | null>(null)
    const fileInputRef = useRef<HTMLInputElement>(null)
    const dropZoneRef = useRef<HTMLDivElement>(null)
    const abortControllerRef = useRef<AbortController | null>(null)
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

    // Cancel in-flight upload and any pending close-timer on unmount.
    useEffect(() => {
        return () => {
            abortControllerRef.current?.abort()
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
        }
    }, [])

    const reset = useCallback(() => {
        setFile(null)
        setTitle("")
        setKey("")
        setBpm("")
        setTags("")
        setCollection("uploads")
        setSelectedSetlistId("")
        setUploading(false)
        setSuccess(false)
        setUploaded(null)
        setRecordingSong(null)
        setProgress(null)
        setAudioError(null)
    }, [])

    // The picker lists upcoming services first (soonest first), then the
    // rest in the caller's order, so the service the chart is for is at the
    // top instead of somewhere in a long recently-edited list.
    const { orderedSetlists, nextService } = useMemo(() => {
        const { upcoming } = splitPublicSetlists(setlists)
        const upcomingIds = new Set(upcoming.map((s) => s.id))
        return {
            orderedSetlists: [...upcoming, ...setlists.filter((s) => !upcomingIds.has(s.id))],
            nextService: upcoming[0] ?? null,
        }
    }, [setlists])

    const handleFileSelect = useCallback((selectedFile: File) => {
        if (isAudioFile(selectedFile)) {
            if (selectedFile.size > MAX_RECORDING_BYTES) {
                toast.error(t("recordings.uploadTooBig", { maxMb: MAX_RECORDING_MB }))
                return
            }
            setAudioError(null)
            setFile(selectedFile)
            return
        }

        if (selectedFile.size > MAX_SIZE_MB * 1024 * 1024) {
            toast.error(t("libraryUpload.fileTooLarge", { max: MAX_SIZE_MB }))
            return
        }

        const validExt = /\.(pdf|xml|musicxml|mxl|mscz|mscx|txt)$/i.test(selectedFile.name)
        if (!validExt) {
            toast.error(t("libraryUpload.unsupportedType"))
            return
        }

        setFile(selectedFile)
        // Auto-fill title from filename
        if (!title) {
            setTitle(selectedFile.name.replace(/\.[^/.]+$/, ''))
        }
    }, [title, t])

    const handleDrop = useCallback((e: React.DragEvent) => {
        e.preventDefault()
        e.stopPropagation()
        dropZoneRef.current?.classList.remove('border-brand')
        const droppedFile = e.dataTransfer.files[0]
        if (droppedFile) handleFileSelect(droppedFile)
    }, [handleFileSelect])

    const handleDragOver = useCallback((e: React.DragEvent) => {
        e.preventDefault()
        dropZoneRef.current?.classList.add('border-brand')
    }, [])

    const handleDragLeave = useCallback(() => {
        dropZoneRef.current?.classList.remove('border-brand')
    }, [])

    const handleRecordingUpload = async () => {
        if (!file || !user || !recordingSong) return
        setUploading(true)
        setAudioError(null)
        setProgress(0)
        abortControllerRef.current?.abort()
        const controller = new AbortController()
        abortControllerRef.current = controller
        try {
            await uploadRecording({
                file,
                songId: recordingSong.id,
                title: file.name.replace(/\.[^/.]+$/, ''),
                onProgress: (f) => setProgress(Math.min(99, Math.round(f * 100))),
                signal: controller.signal,
            })
            if (controller.signal.aborted) return
            setSuccess(true)
            toast.success(t("recordings.recordingUploaded"))
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
            closeTimerRef.current = setTimeout(() => {
                setOpen(false)
                reset()
            }, 1500)
        } catch (err) {
            if ((err as Error).name === 'AbortError') return
            const message = err instanceof Error ? err.message : t("recordings.uploadFailed")
            setAudioError(message)
            toast.error(message)
            setUploading(false)
            setProgress(null)
        }
    }

    const fileIsAudio = file ? isAudioFile(file) : false

    const handleUpload = async () => {
        if (!file || !user) return

        setUploading(true)
        // Replace any stale controller from a previous attempt.
        abortControllerRef.current?.abort()
        const controller = new AbortController()
        abortControllerRef.current = controller

        try {
            const formData = new FormData()
            formData.append('file', file)
            if (title.trim()) formData.append('title', title.trim())
            if (key) formData.append('key', key)
            if (bpm) formData.append('bpm', bpm)
            if (tags.trim()) formData.append('tags', tags.trim())
            if (collection) formData.append('collection', collection)

            const res = await apiFetch('/api/library/upload', {
                method: 'POST',
                body: formData,
                signal: controller.signal,
            })

            if (controller.signal.aborted) return

            if (!res.ok) {
                const data = await res.json().catch(() => ({ error: t("libraryUpload.uploadFailed") }))
                throw new Error(data.error || t("libraryUpload.uploadFailedStatus", { status: res.status }))
            }

            const data = await res.json()
            if (controller.signal.aborted) return
            setSuccess(true)
            const lower = file.name.toLowerCase()
            const uploadedMime = /\.(xml|musicxml|mxl)$/.test(lower)
                ? "application/xml"
                : lower.endsWith('.txt')
                  ? "text/plain"
                  : file.type || "application/pdf"
            const uploadedFile = data.fileId
                ? { id: data.fileId as string, name: title || file.name, mimeType: uploadedMime, metadata: { key } }
                : null
            setUploaded(uploadedFile)
            toast.success(data.message || t("libraryUpload.uploadedToast"))

            // v45-07: invalidate the react-query library cache locally so the new
            // file appears in search / setlist picker without cold reload,
            // then broadcast to any other open tabs via BroadcastChannel.
            queryClient.invalidateQueries({ queryKey: ['library'] })
            broadcastCacheInvalidation()

            // Auto-add to Setlist if selected
            if (selectedSetlistId && onAddToSetlist && uploadedFile) {
                onAddToSetlist(selectedSetlistId, [uploadedFile])
            }

            // Notify parent
            onUploadComplete?.(data.fileId, data.title)

            // When no setlist was picked and a service is coming up, the
            // success screen offers "Add to <next service>" and stays open
            // until the leader answers. Otherwise close after a moment —
            // track timer so unmount can clear it.
            if (!selectedSetlistId && onAddToSetlist && uploadedFile && nextService) return
            if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
            closeTimerRef.current = setTimeout(() => {
                setOpen(false)
                reset()
            }, 1500)

        } catch (err) {
            if ((err as Error).name === 'AbortError') return
            toast.error(err instanceof Error ? err.message : t("libraryUpload.uploadFailed"))
            setUploading(false)
        }
    }

    return (
        <Dialog open={open} onOpenChange={(v) => { setOpen(v); if (!v) reset() }}>
            <DialogTrigger asChild>
                <Button variant="outline" size="sm" className="gap-2">
                    <Upload className="h-4 w-4" />
                    {t("libraryUpload.trigger")}
                </Button>
            </DialogTrigger>

            <DialogContent className="w-full sm:max-w-md bg-background border-border text-foreground">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <Music className="h-5 w-5 text-brand" />
                        {t("libraryUpload.dialogTitle")}
                    </DialogTitle>
                    <VisuallyHidden>
                        <DialogDescription>{t("libraryUpload.dialogDescription")}</DialogDescription>
                    </VisuallyHidden>
                </DialogHeader>

                {success ? (
                    <div className="flex flex-col items-center gap-3 py-8" data-testid="upload-success">
                        <CheckCircle aria-hidden="true" className="h-12 w-12 text-success" />
                        <p role="status" className="text-sm text-foreground">{fileIsAudio ? t("recordings.recordingUploaded") : t("libraryUpload.uploadedSuccess")}</p>
                        {!selectedSetlistId && onAddToSetlist && uploaded && nextService && (
                            <div className="mt-2 flex w-full flex-col gap-2">
                                <Button
                                    data-testid="upload-add-to-next"
                                    onClick={() => {
                                        onAddToSetlist(nextService.id, [uploaded])
                                        setOpen(false)
                                        reset()
                                    }}
                                    className="w-full h-11 bg-primary text-primary-foreground hover:bg-primary/90 font-bold"
                                >
                                    <ListPlus aria-hidden="true" className="h-4 w-4 me-2" />
                                    <span className="truncate">{t("libraryUpload.addToNext", { setlistName: nextService.name })}</span>
                                </Button>
                                <Button
                                    variant="outline"
                                    data-testid="upload-done"
                                    onClick={() => { setOpen(false); reset() }}
                                    className="w-full h-11"
                                >
                                    {t("libraryUpload.done")}
                                </Button>
                            </div>
                        )}
                    </div>
                ) : (
                    <div className="space-y-4">
                        {/* Drop zone / File picker */}
                        {!file ? (
                            <div
                                ref={dropZoneRef}
                                onDrop={handleDrop}
                                onDragOver={handleDragOver}
                                onDragLeave={handleDragLeave}
                                onClick={() => fileInputRef.current?.click()}
                                className="border-2 border-dashed border-border rounded-lg p-4 sm:p-8 text-center cursor-pointer hover:border-muted-foreground transition-colors"
                            >
                                <FileUp className="h-8 w-8 text-muted-foreground mx-auto mb-3" />
                                <p className="text-sm text-muted-foreground mb-1">
                                    {interpolateNodes(t("libraryUpload.dropPrompt"), { browse: <span className="text-brand">{t("libraryUpload.browse")}</span> })}
                                </p>
                                <p className="text-xs text-muted-foreground">{t("libraryUpload.acceptedHint", { max: MAX_SIZE_MB })}</p>
                                <input
                                    ref={fileInputRef}
                                    type="file"
                                    accept={ACCEPTED_TYPES}
                                    className="hidden"
                                    onChange={(e) => {
                                        const f = e.target.files?.[0]
                                        if (f) handleFileSelect(f)
                                    }}
                                />
                            </div>
                        ) : (
                            <div className="flex items-center gap-3 p-3 bg-muted rounded-lg border border-border">
                                <div className="h-10 w-10 bg-brand/10 rounded-lg flex items-center justify-center shrink-0">
                                    <FileUp className="h-5 w-5 text-brand" />
                                </div>
                                <div className="flex-1 min-w-0">
                                    <p className="text-sm font-medium truncate">{file.name}</p>
                                    <p className="text-xs text-muted-foreground">{t("libraryUpload.fileSizeKb", { size: (file.size / 1024).toFixed(0) })}</p>
                                </div>
                                <button type="button" onClick={() => { setFile(null); setRecordingSong(null); setAudioError(null) }} className="-me-2 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={t("libraryUpload.removeFile")}>
                                    <X className="h-4 w-4" />
                                </button>
                            </div>
                        )}

                        {/* Audio: which song is this a recording of? */}
                        {file && fileIsAudio && (
                            <div className="space-y-3" data-testid="recording-upload-branch">
                                {recordingSong ? (
                                    <div className="flex items-center gap-2 rounded-md border border-brand/30 bg-brand/10 px-3 py-2">
                                        <p className="min-w-0 flex-1 truncate text-sm" data-testid="recording-song-chosen">
                                            {t("recordings.recordingFor", { title: recordingSong.title })}
                                        </p>
                                        <button
                                            type="button"
                                            disabled={uploading}
                                            onClick={() => setRecordingSong(null)}
                                            className="min-h-11 shrink-0 rounded-md px-2 text-sm text-brand hover:bg-accent disabled:opacity-60"
                                        >
                                            {t("recordings.changeSong")}
                                        </button>
                                    </div>
                                ) : (
                                    <RecordingSongPicker onPick={setRecordingSong} />
                                )}
                                {audioError && (
                                    <p role="alert" className="text-sm text-destructive">{audioError}</p>
                                )}
                                <Button
                                    data-testid="recording-upload-submit"
                                    onClick={() => void handleRecordingUpload()}
                                    disabled={uploading || !recordingSong}
                                    className="w-full bg-brand hover:bg-brand/90 text-brand-foreground"
                                >
                                    {uploading ? (
                                        <>
                                            <Loader2 className="h-4 w-4 animate-spin me-2" />
                                            <span aria-live="polite">
                                                {progress !== null ? t("recordings.uploadProgress", { percent: progress }) : t("libraryUpload.uploading")}
                                            </span>
                                        </>
                                    ) : (
                                        <>
                                            <Upload className="h-4 w-4 me-2" />
                                            {t("recordings.uploadRecordingSubmit")}
                                        </>
                                    )}
                                </Button>
                            </div>
                        )}

                        {/* Metadata fields */}
                        {file && !fileIsAudio && (
                            <>
                                {/* Title */}
                                <div>
                                    <label htmlFor="upload-title" className="text-xs text-muted-foreground mb-1 block">{t("libraryUpload.titleLabel")}</label>
                                    <Input
                                        id="upload-title"
                                        value={title}
                                        onChange={(e) => setTitle(e.target.value)}
                                        placeholder={t("libraryUpload.titlePlaceholder")}
                                    />
                                </div>

                                {/* Key + BPM row */}
                                <div className="flex gap-3">
                                    <div className="flex-1">
                                        <label htmlFor="upload-key" className="text-xs text-muted-foreground mb-1 block">{t("libraryUpload.keyLabel")}</label>
                                        <select
                                            id="upload-key"
                                            value={key}
                                            onChange={(e) => setKey(e.target.value)}
                                            className="w-full h-11 px-3 rounded-md bg-muted/30 border border-border text-foreground text-sm focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
                                        >
                                            <option value="">—</option>
                                            {KEY_OPTIONS.filter(k => k).map(k => (
                                                <option key={k} value={k}>{k}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="flex-1">
                                        <label htmlFor="upload-bpm" className="text-xs text-muted-foreground mb-1 block">{t("libraryUpload.bpmLabel")}</label>
                                        <Input
                                            id="upload-bpm"
                                            type="number"
                                            value={bpm}
                                            onChange={(e) => setBpm(e.target.value)}
                                            placeholder={t("libraryUpload.bpmPlaceholder")}
                                            min={30}
                                            max={300}
                                        />
                                    </div>
                                </div>

                                {/* Tags */}
                                <div>
                                    <label htmlFor="upload-tags" className="text-xs text-muted-foreground mb-1 block">{t("libraryUpload.tagsLabel")}</label>
                                    <Input
                                        id="upload-tags"
                                        value={tags}
                                        onChange={(e) => setTags(e.target.value)}
                                        placeholder={t("libraryUpload.tagsPlaceholder")}
                                    />
                                </div>

                                {/* Collection */}
                                <div>
                                    <label htmlFor="upload-collection" className="text-xs text-muted-foreground mb-1 block">{t("libraryUpload.sectionLabel")}</label>
                                    <select
                                        id="upload-collection"
                                        value={collection}
                                        onChange={(e) => setCollection(e.target.value)}
                                        className="w-full h-11 px-3 rounded-md bg-muted/30 border border-border text-foreground text-sm focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
                                    >
                                        <option value="crc">{coreSectionLabel(org)}</option>
                                        {/* i18n-ignore: songbook collection name (data) */}
                                        {!isBandTenant(org) && <option value="supplemental">Shireinu</option>}
                                        {/* i18n-ignore: songbook collection name (data) */}
                                        {!isBandTenant(org) && <option value="nava">Nava Tehilah</option>}
                                        <option value="uploads">{t("libraryUpload.sectionUploads")}</option>
                                    </select>
                                </div>

                                {/* Add to Setlist */}
                                {setlists.length > 0 && (
                                    <div>
                                        <label htmlFor="upload-setlist" className="text-xs text-brand font-medium mb-1 block">{t("libraryUpload.addToSetlist")}</label>
                                        <select
                                            id="upload-setlist"
                                            value={selectedSetlistId}
                                            onChange={(e) => setSelectedSetlistId(e.target.value)}
                                            className="w-full h-11 px-3 rounded-md bg-brand/10 border border-brand/30 text-foreground text-sm focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring"
                                        >
                                            <option value="">{t("libraryUpload.dontAddToSetlist")}</option>
                                            {orderedSetlists.map(s => (
                                                <option key={s.id} value={s.id}>{s.name}</option>
                                            ))}
                                        </select>
                                    </div>
                                )}

                                {/* Upload button */}
                                <Button
                                    onClick={handleUpload}
                                    disabled={uploading}
                                    className="w-full bg-brand hover:bg-brand/90 text-brand-foreground"
                                >
                                    {uploading ? (
                                        <>
                                            <Loader2 className="h-4 w-4 animate-spin me-2" />
                                            {t("libraryUpload.uploading")}
                                        </>
                                    ) : (
                                        <>
                                            <Upload className="h-4 w-4 me-2" />
                                            {t("libraryUpload.submit")}
                                        </>
                                    )}
                                </Button>
                            </>
                        )}
                    </div>
                )}
            </DialogContent>
        </Dialog>
    )
}
