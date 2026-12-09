import { useState, useEffect, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import AiDisclaimerBanner from "@/components/AiDisclaimerBanner";
import PriorSessionNotesPanel from "@/components/PriorSessionNotesPanel";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Checkbox } from "@/components/ui/checkbox";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  FileText, Brain, CheckCircle, Clock, Lightbulb, Sparkles,
  Plus, X, ChevronDown, ChevronUp, Loader2, Mic, ChevronsUpDown, Check, AlertTriangle,
  ClipboardCheck, TrendingUp
} from "lucide-react";
import { VoiceInput } from "@/components/VoiceInput";
import { TextToSpeech } from "@/components/TextToSpeech";
import { apiRequest, queryClient, streamRequest } from "@/lib/queryClient";
import { parsePlanSuggestion } from "@/lib/planSuggestion";
import { extractSoapPreview } from "@/lib/soapPreview";
import { sumTimeBlockRates } from "@/lib/timeBlocks";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { useSoapDraft } from "@/hooks/useSoapDraft";
import { fromDraftBilling, toDraftBilling } from "@/lib/soapDraftBilling";
import { applyRatingsToAllActivities, buildRequestAssessment, mergeGlobalAssessment } from "@/lib/soapRatings";
import { derivePracticeUnitRate, describeUnitRate } from "@/lib/practiceRate";
import { DraftSavedIndicator } from "@/components/DraftSavedIndicator";
import { type SoapNote, type Patient, type CptCode, type TherapyBank, type ExerciseBank } from "@shared/schema";
import { type ActivityCptPairing, cptNameFor, reconcileCptCodesWithPairings } from "@shared/activityCpt";
import { describeBilledUnits, formatUnits, getMissingRequiredFields } from "@/lib/soapForm";
import {
  GOAL_LINKS_RETRY_AFTER_RELOAD_HINT,
  RESTORED_SAVED_NOTE_MESSAGE,
  SOAP_SAVE_BLOCKED_NO_USER,
  SOAP_SAVE_DISCARD_ACTION,
  SOAP_SAVE_DISCARD_CONFIRM,
  SOAP_SAVE_REFUSED_IDS_DIFFER_NOTE,
  SOAP_SAVE_REFUSED_MESSAGE,
  START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM,
  classifySoapSaveError,
  describeSoapSave,
  describeSoapSaveFailure,
  goalLinksCanRetry,
  linkGoalProgress,
  saveNoteThenLinkGoals,
  type GoalLinkStatus,
  type SoapSaveFailure,
} from "@/lib/soapSaveOutcome";
import {
  beginSoapSaveOperation,
  discardSoapSaveOperation,
  findSoapSaveOperation,
  findSoapSaveOperationByKey,
  markSoapNoteSaved,
  markSoapSaveUnconfirmed,
  restoredGoalLinkStatus,
  settleSoapSaveGoalLinks,
  soapSaveOperationMismatch,
} from "@/lib/soapSaveOperation";
import ActivityCptPairingEditor from "@/components/ActivityCptPairingEditor";
import GeneratedSoapSection, { type SoapSectionKey } from "@/components/GeneratedSoapSection";

// ============================================
// FEATURE FLAGS
// ============================================

/**
 * Show the standalone "Interventions" card under the Objective tab.
 *
 * Disabled April 2026 — the library duplicated activity-level items now
 * living in (O) Activities Performed. Flip back to true to re-enable;
 * the API, schema, and seed are all still in place.
 */
const SHOW_INTERVENTIONS_CARD = false;

// ============================================
// OT-SPECIFIC DROPDOWN OPTIONS (from OT template)
// ============================================

const MOOD_OPTIONS = [
  "Calm", "Energetic", "Distracted", "Resistant", "Cooperative",
  "Anxious", "Avoidant", "Oppositional", "Tearful", "Engaged"
];

const TARGETED_SKILLS = [
  "Postural Control", "Bilateral Coordination", "Crossing Midline",
  "Fine Motor Precision", "Grasp Strength", "Hand Endurance",
  "Visual Motor Integration", "Ocular Motor Control",
  "Sensory Regulation (calming)", "Sensory Regulation (alerting)",
  "Core Strength", "Attention / Focus", "Motor Planning",
  "Body Awareness", "Balance / Equilibrium", "ADL Independence",
  "Graphomotor", "Tool Use", "Praxis / Sequencing", "Self-Advocacy / Interoception"
];

// All activities organized by category (NO CPT codes shown - AI suggests codes for provider review)
// Seeded from the practice's existing OT + ST exercise library (April 2026).
// AI billing logic infers the right CPT family from the activity suffix
// (- Strength → 97110, - Coordination → 97112, - Functional → 97530,
//  - ADL → 97535, ST - … → 92507/92521-26).
const ACTIVITY_CATEGORIES = [
  {
    name: "Strengthening Activities",
    activities: [
      "Core / Gross Motor Play - Strength",
      "Feeding / Oral-Motor - Strengthening",
      "Fine Motor Tabletop Activities - Strengthening",
      "Lycra Swing - Strength / Endurance",
      "Obstacle Course - Strength / Endurance",
      "Platform Swing - Strength / Endurance",
      "Pre-Writing / Handwriting - Hand Strength / Endurance",
      "Pumpkin / Moon Swing - Strength",
      "Rope Ladder - Strengthening",
      "Thera-Putty - Strengthening",
      "Trampoline - Strengthening",
    ],
  },
  {
    name: "Balance & Motor Planning",
    activities: [
      "Core / Gross Motor Play - Coordination",
      "Fine Motor Tabletop Activities - Coordination",
      "Lycra Swing - Neuromuscular",
      "Obstacle Course - Balance / Coordination",
      "Platform Swing - Balance",
      "Pre-Writing / Handwriting - Stability",
      "Pumpkin / Moon Swing - Core",
      "Rope Ladder - Postural Control",
      // Moved from Fine Motor & ADL per clinician review (Megan, 9/13):
      // rope ladder is a balance/motor-planning activity.
      "Rope Ladder - Functional",
      "Trampoline - Coordination",
      "Trampoline - Motor Planning",
      "Trapeze Swing - Coordination",
    ],
  },
  {
    name: "Fine Motor & ADL",
    activities: [
      "ADLs (Dressing / Self-Care)",
      "Core / Gross Motor Play - Functional",
      "Executive Function / Structured Play",
      "Feeding / Oral-Motor - ADL",
      "Feeding / Oral-Motor - Functional",
      "Fine Motor Tabletop Activities - Handwriting",
      "Obstacle Course - Functional",
      "Pre-Writing / Handwriting - Functional Fine Motor",
      "Social Play / Turn-Taking",
      "Thera-Putty - Functional",
      "Thera-Putty - Hand Manipulation",
    ],
  },
  {
    name: "Sensory & Regulation",
    activities: [
      // Swings moved here from Fine Motor & ADL per clinician review
      // (Megan, 9/13): suspended equipment is sensory/regulation work.
      "Lycra Swing - Therapeutic",
      "Platform Swing - Functional",
      "Pumpkin / Moon Swing - Functional",
      "Sensory Bin / Tactile Play",
      "Sensory Brushing - Joint Compressions",
      "Sensory Brushing - Regulation to Support Function",
      "Sensory Regulation Activities - Functional",
      "Sensory Regulation Activities - Neuro",
    ],
  },
  {
    name: "Speech Therapy",
    activities: [
      "ST - Eval of speech sound production with evaluation of language comprehension",
      "ST - Evaluation of speech fluency",
      "ST - Evaluation of speech sound production",
      "ST - Speech, language, voice, communication therapy",
      "ST - Swallowing therapy",
    ],
  },
];

// Default rate per 15-minute unit
const DEFAULT_UNIT_RATE = 289;

// CPT Code definitions with reimbursement rates (all use $289/unit by default)
const CPT_CODE_INFO = {
  "97530": { name: "Therapeutic Activities", rate: DEFAULT_UNIT_RATE, description: "Dynamic activities to improve functional performance" },
  "97533": { name: "Sensory Integration", rate: DEFAULT_UNIT_RATE, description: "Sensory integrative techniques to enhance sensory processing" },
  "97112": { name: "Neuromuscular Re-education", rate: DEFAULT_UNIT_RATE, description: "Movement, balance, coordination, kinesthetic sense" },
  "97110": { name: "Therapeutic Exercise", rate: DEFAULT_UNIT_RATE, description: "Exercises to develop strength, endurance, flexibility" },
};

const ASSESSMENT_OPTIONS = {
  performance: ["Improved", "Stable", "Regression"],
  assistance: ["Independent", "Verbal Cues Only", "Visual/Gestural Cues", "Tactile Cues", "Minimal Assist", "Moderate Assist", "Maximal Assist", "Dependent"],
  strength: ["Strong", "Adequate", "Fatigued", "Weak"],
  motorPlanning: ["Intact", "Mild Difficulty", "Moderate Difficulty", "Severe Difficulty"],
  sensoryRegulation: ["Well-Regulated", "Needed Minimal Supports", "Required Frequent Supports", "Unable to Regulate"]
};

// Speech-therapy assessment dimensions. ST sessions are evaluated on different
// clinical dimensions than OT (cueing levels, accuracy, stimulability, carryover)
// rather than strength / motor planning / sensory regulation. Only activities
// in the "Speech Therapy" category render these.
const ST_ASSESSMENT_OPTIONS = {
  performance: ["Improved", "Stable", "Regression"],
  cueingLevel: ["Independent", "Visual", "Verbal", "Tactile", "Modeled", "Hand-over-hand"],
  accuracy: ["0-25%", "25-50%", "50-75%", "75-90%", "90-100%"],
  stimulability: ["Yes", "Emerging", "No"],
  carryover: ["Spontaneous", "Prompted", "Not yet"],
};

// Activity name prefix used for ST library items. Reliable because the seeded
// ST entries all start with "ST -" (e.g. "ST - Speech, language, voice,
// communication therapy"). When true, render ST dropdowns instead of OT.
export function isStActivity(name: string): boolean {
  return /^ST\s*-/.test(name.trim());
}

// Type for activity with full assessment. All fields are optional so a single
// shape can hold either an OT-flavored assessment or an ST-flavored one. The
// renderer picks which subset to show based on isStActivity(name). Existing
// notes saved before ST fields existed will simply have ST fields undefined,
// and vice versa — both round-trip through the JSONB column unchanged.
interface ActivityAssessment {
  // OT dimensions
  performance?: string;
  assistance?: string;
  strength?: string;
  motorPlanning?: string;
  sensoryRegulation?: string;
  // ST dimensions (performance shared with OT above)
  cueingLevel?: string;
  accuracy?: string;
  stimulability?: string;
  carryover?: string;
}

interface ActivityWithAssessment {
  name: string;
  assessment: ActivityAssessment;
  /**
   * Therapist's narrative for this activity: what happened and how the
   * patient responded (before → intervention → response → functional change).
   * Primary clinical input per clinician feedback (Kelli, Sept 2026) — the
   * structured ratings above are optional supplements. Rides through the
   * activities JSONB unchanged, so older notes without it stay valid.
   */
  response?: string;
}

const DEFAULT_ACTIVITY_ASSESSMENT: ActivityAssessment = {
  performance: "",
  assistance: "",
  strength: "",
  motorPlanning: "",
  sensoryRegulation: "",
  cueingLevel: "",
  accuracy: "",
  stimulability: "",
  carryover: "",
};

const PLAN_OPTIONS = [
  "Continue Current Goals", "Modify Goals", "Add New Strategies",
  "Trial New Equipment", "Increase Home Program"
];

// ============================================
// MAIN COMPONENT
// ============================================

export default function SoapNotes() {
  const { toast } = useToast();
  const { user, isAdmin } = useAuth();

  // Voice input toggle
  const [showVoiceInput, setShowVoiceInput] = useState(false);

  // Session info
  const [selectedPatient, setSelectedPatient] = useState<number | null>(null);
  const [patientSearchOpen, setPatientSearchOpen] = useState(false);
  const [patientSearch, setPatientSearch] = useState("");
  const [isNewPatient, setIsNewPatient] = useState(false);
  const [newPatientData, setNewPatientData] = useState({ firstName: "", lastName: "" });
  const [sessionDate, setSessionDate] = useState(new Date().toISOString().split('T')[0]);
  const [duration, setDuration] = useState(45); // Standard session length
  const [sessionType, setSessionType] = useState("treatment"); // treatment, initial_eval, re_eval
  const [location, setLocation] = useState("Sensory Gym");
  const [ratePerUnit, setRatePerUnit] = useState(DEFAULT_UNIT_RATE); // replaced by the practice rate once /api/cpt-codes loads
  // True once the admin typed a rate by hand; the practice-rate pre-fill
  // never overwrites a manual value.
  const [rateTouched, setRateTouched] = useState(false);

  // Prefill from the calendar: "Write Session Note" on an appointment links
  // here with the visit's patient and date, so the therapist does not have to
  // find the patient again in a list they were just looking at.
  // NOTE: `setLocation` above is this page's session-location state, not the
  // router — hence reading the query string directly.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const patientIdParam = params.get('patientId');
    const dateParam = params.get('date');
    if (patientIdParam) {
      const parsed = parseInt(patientIdParam, 10);
      if (Number.isFinite(parsed)) setSelectedPatient(parsed);
    }
    if (dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam)) {
      setSessionDate(dateParam);
    }
    // Once only, on mount — later edits by the user must not be overwritten.
  }, []);

  // Subjective
  const [mood, setMood] = useState("");
  const [caregiverReport, setCaregiverReport] = useState("");
  const [selectedTherapies, setSelectedTherapies] = useState<string[]>([]);
  const [newTherapyInput, setNewTherapyInput] = useState("");

  // Objective - Selected activities with individual assessments
  const [selectedActivities, setSelectedActivities] = useState<ActivityWithAssessment[]>([]);
  // Intervention templates (newer system — categorized library shared
  // across practices, with practice-custom overrides). Lives alongside
  // the existing Activities picker; therapists can use either.
  const [selectedInterventions, setSelectedInterventions] = useState<string[]>([]);
  const [expandedInterventionCategories, setExpandedInterventionCategories] = useState<string[]>([]);
  const [expandedCategories, setExpandedCategories] = useState<string[]>(["Strengthening Activities"]);
  const [newExerciseInputs, setNewExerciseInputs] = useState<Record<string, string>>({});
  const [applyToAllAssessment, setApplyToAllAssessment] = useState<ActivityAssessment>({ ...DEFAULT_ACTIVITY_ASSESSMENT });

  // Assessment selections
  const [assessment, setAssessment] = useState({
    performance: "",
    assistance: "",
    strength: "",
    motorPlanning: "",
    sensoryRegulation: ""
  });

  // Plan
  const [planNextSteps, setPlanNextSteps] = useState("");
  const [nextSessionFocus, setNextSessionFocus] = useState("");
  const [homeProgram, setHomeProgram] = useState("");

  // Goal Progress tracking for SOAP note linking
  const [goalProgressEntries, setGoalProgressEntries] = useState<Array<{
    goalId: number;
    goalDescription: string;
    progressNote: string;
    progressPercentage: number;
  }>>([]);

  // AI Generated content
  const [isGenerating, setIsGenerating] = useState(false);
  // Demo-only test fixture (therapybill-qa #2): lets a demo user run the
  // rule-based fallback generator instead of the AI. The server honours the
  // flag only for demo practices; the checkbox is only rendered for them.
  const [forceFallback, setForceFallback] = useState(false);
  const { data: currentPractice } = useQuery<any>({
    queryKey: ["/api/practices", user?.practiceId],
    enabled: !!user?.practiceId,
    retry: false,
  });
  const isDemoPractice = currentPractice?.isDemo === true;
  // The "rule-based fallback" checkbox is a QA tool, not something a demo
  // visitor needs. It shows for platform operators, or when the page is opened
  // with ?qa=1.
  const showDemoQaTools =
    isDemoPractice &&
    (!!(user as any)?.isPlatformAdmin ||
      (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('qa') === '1'));
  // Live preview text assembled from streamed SOAP deltas while generating.
  const [streamPreview, setStreamPreview] = useState("");
  const [generatedNote, setGeneratedNote] = useState<{
    subjective: string;
    objective: string;
    assessment: string;
    plan: string;
    cptCodes: Array<{
      code: string;
      name: string;
      units: number;
      rationale: string;
      reimbursement: number;
      activitiesAssigned?: string[];
    }>;
    /**
     * One suggested CPT code per documented activity — the Objective pairing.
     * Single source of truth: editing a pairing re-derives cptCodes/timeBlocks
     * via reconcileCptCodesWithPairings so the two views never contradict.
     */
    activityCptPairings?: ActivityCptPairing[];
    timeBlocks?: Array<{
      blockNumber: number;
      startMinute: number;
      endMinute: number;
      code: string;
      codeName: string;
      rate: number;
      activities: string[];
    }>;
    billingRationale?: string;
    auditNotes?: string[];
    totalReimbursement?: number;
    generationMode?: "ai" | "fallback";
  } | null>(null);

  // Post-save state: tracks the just-saved note so we can show a confirmation
  // banner with "View saved note" + "Start new note" actions instead of
  // auto-clearing. Cleared when the user starts a new note.
  const [savedNoteInfo, setSavedNoteInfo] = useState<{
    soapNoteId: number | null;
    claimNumber: string | null;
    claimAmount: string | null;
    patientName: string | null;
    // The note save and the goal-link request are separate results; a note
    // can be saved while its goal links are unconfirmed (see lib/soapSaveOutcome).
    goalLinkStatus: GoalLinkStatus;
    // The operation key of the save that stored this note, kept so its goal
    // links can be sent again without linking them twice.
    operationKey: string | null;
    // True when this was read back from the stored save operation (after a
    // reload, or on returning to this patient) rather than set by a save that
    // just finished on this page.
    restored?: boolean;
  } | null>(null);
  // A save request that did not come back "saved": what the server said (or
  // that it said nothing usable), and which stored operation and patient it
  // was for. See lib/soapSaveOutcome.
  const [saveIssue, setSaveIssue] = useState<
    (SoapSaveFailure & { operationKey: string | null; patientId: number | null }) | null
  >(null);
  const saveIssueMessages = saveIssue ? describeSoapSaveFailure(saveIssue) : null;
  // True once the save request of the current attempt has been sent; a
  // failure before that (creating a new patient) is not a save outcome.
  const saveRequestSentRef = useRef(false);
  // True while a save started on this page is running, and the key it uses.
  const saveInFlightRef = useRef(false);
  const saveOperationKeyRef = useRef<string | null>(null);
  const [retryingGoalLinks, setRetryingGoalLinks] = useState(false);
  // The signed-in user's id as the stored save operations record it. Null
  // until it is known; nothing is saved under a placeholder.
  const saveUserId = user?.id ? String(user.id) : null;

  // Read the stored save operation for the user and patient on screen: on
  // load (the patient arrives from the restored draft or the URL) and
  // whenever either changes. What it says is shown instead of starting over:
  //  - saved: the saved banner comes back, with the goal-link retry when the
  //    links are still open, so the form cannot be saved as a second note;
  //  - pending / unconfirmed: the "save not confirmed" notice comes back, and
  //    the next Save repeats that same operation.
  // A notice or restored banner belongs to its patient and goes when the
  // patient changes; a banner set by a save that just finished stays until
  // "Start new note", as before.
  useEffect(() => {
    if (saveInFlightRef.current) return;
    const entry = saveUserId && selectedPatient
      ? findSoapSaveOperation({ userId: saveUserId, patientId: selectedPatient })
      : null;
    setSaveIssue((prev) => {
      // A refused save request stays on screen while its patient does, so a
      // change of the signed-in user can be compared with it.
      if (prev?.kind === "key_unavailable" && prev.patientId === selectedPatient) return prev;
      if (entry && entry.noteStatus !== "saved") {
        return { kind: "unconfirmed", soapNoteId: null, operationKey: entry.operationKey, patientId: entry.patientId };
      }
      return null;
    });
    setSavedNoteInfo((prev) => {
      if (prev && !prev.restored) return prev;
      if (!entry || entry.noteStatus !== "saved") return null;
      return {
        soapNoteId: entry.soapNoteId,
        claimNumber: null,
        claimAmount: null,
        patientName: null,
        goalLinkStatus: restoredGoalLinkStatus(entry.goalLinkStatus),
        operationKey: entry.operationKey,
        restored: true,
      };
    });
  }, [saveUserId, selectedPatient]);
  const savedSaveMessages = savedNoteInfo
    ? describeSoapSave({
        goalLinkStatus: savedNoteInfo.goalLinkStatus,
        hasClaim: !!savedNoteInfo.claimNumber,
      })
    : null;

  // Server-side autosave of the AI-generated SOAP draft.
  // localStorage above keeps the raw inputs (per-browser); this keeps the
  // generated S-O-A-P so it survives device switches and cache clears.
  //
  // generatedNoteForPatientRef stamps which patient the current generatedNote
  // belongs to. On patient switch, generatedNote may briefly still hold the
  // previous patient's content (restore is async); the autosave effect uses
  // the ref to refuse to save A's content under B's id.
  const generatedNoteForPatientRef = useRef<number | null>(null);

  const {
    save: saveDraft,
    clear: clearDraft,
    lastSavedAt: draftLastSavedAt,
    isSaving: draftSaving,
    error: draftError,
  } = useSoapDraft({
    patientId: selectedPatient,
    onRestore: (draft) => {
      if (draft.subjective || draft.objective || draft.assessment || draft.plan) {
        // Billing comes back from THIS patient's draft (the draft is keyed by
        // therapist + patient), never carried over from the previous
        // patient's in-memory note. A draft saved before the billing column
        // existed restores with empty billing, exactly as before.
        setGeneratedNote({
          subjective: draft.subjective ?? "",
          objective: draft.objective ?? "",
          assessment: draft.assessment ?? "",
          plan: draft.plan ?? "",
          ...fromDraftBilling(draft.billing),
        });
        generatedNoteForPatientRef.current = selectedPatient;
      }
    },
  });

  // Surface autosave failures instead of swallowing them (therapybill-qa #3):
  // useSoapDraft only records the error in state, and until now nothing on
  // the page read it, so a draft endpoint that fails on every call looked
  // identical to one that never ran. The hook clears `error` at the start of
  // each attempt, so a repeat failure re-fires this effect.
  useEffect(() => {
    if (!draftError) return;
    toast({
      title: "Draft not saved",
      description:
        "Your note is still on this page but the autosave failed. Copy anything important before leaving, then try again.",
      variant: "destructive",
    });
  }, [draftError, toast]);

  // Autosave the generated SOAP whenever it changes. Only fires when the
  // current generatedNote was actually produced for the current selectedPatient
  // — guards against the brief window when patient changes but generatedNote
  // still holds the previous patient's content.
  useEffect(() => {
    if (!generatedNote || !selectedPatient) return;
    if (generatedNoteForPatientRef.current !== selectedPatient) return;
    saveDraft({
      subjective: generatedNote.subjective,
      objective: generatedNote.objective,
      assessment: generatedNote.assessment,
      plan: generatedNote.plan,
      location,
      sessionType,
      // Codes, pairings, time blocks, rationale and total ride along so the
      // review state survives a trip to another page (QA 2026-11-18).
      billing: toDraftBilling(generatedNote),
    });
  }, [
    generatedNote?.subjective,
    generatedNote?.objective,
    generatedNote?.assessment,
    generatedNote?.plan,
    // Billing edits (pairing changes re-derive codes/blocks/total) must
    // re-arm the autosave too, or the draft keeps the pre-edit codes.
    generatedNote?.cptCodes,
    generatedNote?.activityCptPairings,
    generatedNote?.timeBlocks,
    generatedNote?.billingRationale,
    generatedNote?.totalReimbursement,
    selectedPatient,
    saveDraft,
    location,
    sessionType,
  ]);

  // Persist form data to sessionStorage (clinical PHI — clears on tab close)
  const STORAGE_KEY = "soap-notes-draft";

  // Restore form data from sessionStorage on mount
  useEffect(() => {
    const saved = sessionStorage.getItem(STORAGE_KEY);
    if (saved) {
      try {
        const data = JSON.parse(saved);
        if (data.selectedPatient) setSelectedPatient(data.selectedPatient);
        if (data.sessionDate) setSessionDate(data.sessionDate);
        if (data.duration) setDuration(data.duration);
        if (data.location) setLocation(data.location);
        if (data.mood) setMood(data.mood);
        if (data.caregiverReport) setCaregiverReport(data.caregiverReport);
        if (data.selectedActivities) setSelectedActivities(data.selectedActivities);
        if (data.selectedTherapies) setSelectedTherapies(data.selectedTherapies);
        if (Array.isArray(data.selectedInterventions)) setSelectedInterventions(data.selectedInterventions);
        if (data.assessment) setAssessment(data.assessment);
        if (data.planNextSteps) setPlanNextSteps(data.planNextSteps);
        if (data.nextSessionFocus) setNextSessionFocus(data.nextSessionFocus);
        if (data.homeProgram) setHomeProgram(data.homeProgram);
      } catch (e) {
        // Invalid saved data, ignore
      }
    }
  }, []);

  // Save the in-progress draft to sessionStorage on every change so an
  // accidental refresh doesn't lose work. This is clinical PHI at rest in the
  // browser: it lives in sessionStorage (cleared on tab close) and is also
  // explicitly wiped on logout, idle-timeout, and successful submit via
  // clearSensitiveStorage. Keep it that way — do not move this to localStorage
  // (survives tab close) without a PHI review.
  //
  // Static analysis flags this write as clear-text storage of sensitive data.
  // It is an accepted trade-off: the draft holds only what the clinician has
  // typed so far, it is per-tab, and every exit clears it (sign-out, the
  // session-expired redirect, idle timeout, successful save). The server-side
  // draft (useSoapDraft) is the encrypted copy. The clearing paths are pinned
  // by client/src/__tests__/soapDraftStorageClearing.test.ts; changing any of
  // them should be a deliberate decision, not a side effect.
  useEffect(() => {
    const data = {
      selectedPatient,
      sessionDate,
      duration,
      location,
      mood,
      caregiverReport,
      selectedActivities,
      selectedTherapies,
      selectedInterventions,
      assessment,
      planNextSteps,
      nextSessionFocus,
      homeProgram,
    };
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  }, [selectedPatient, sessionDate, duration, location, mood, caregiverReport, selectedActivities, selectedTherapies, selectedInterventions, assessment, planNextSteps, nextSessionFocus, homeProgram]);

  const { data: patients, isLoading: patientsLoading } = useQuery<Patient[]>({
    queryKey: ["/api/patients"],
    retry: false,
  });

  // A restored saved banner carries no name of its own: it is the patient on
  // screen. A banner from a save that just finished keeps the name it was given.
  const savedNotePatientName = savedNoteInfo
    ? savedNoteInfo.patientName ??
      (() => {
        const p = savedNoteInfo.restored ? patients?.find((x) => x.id === selectedPatient) : undefined;
        return p ? `${p.firstName} ${p.lastName}` : null;
      })()
    : null;

  const { data: cptCodes } = useQuery<CptCode[]>({
    queryKey: ["/api/cpt-codes"],
    retry: false,
  });

  // Pre-fill Rate/Unit with the practice's configured charge for the session
  // type's codes (the number generation will actually bill), falling back to
  // the flat estimate. A hand-typed rate is never overwritten.
  useEffect(() => {
    if (rateTouched) return;
    setRatePerUnit(derivePracticeUnitRate(cptCodes, sessionType).rate);
  }, [cptCodes, sessionType, rateTouched]);

  const { data: existingSoapNotes } = useQuery<SoapNote[]>({
    queryKey: ["/api/soap-notes"],
    retry: false,
  });

  // Therapy Bank - practice-wide saved therapies
  const { data: therapyBank, isLoading: therapyBankLoading } = useQuery<TherapyBank[]>({
    queryKey: ["/api/therapy-bank"],
    retry: false,
  });

  // Intervention templates — system defaults + practice custom rows,
  // grouped by category. Categories come back in seed order.
  const { data: interventionTemplates } = useQuery<{
    categories: Array<{ category: string; items: Array<{ id: number; name: string; isCustom: boolean }> }>;
  }>({
    queryKey: ["/api/soap-intervention-templates"],
    retry: false,
  });
  const toggleInterventionCategory = (cat: string) => {
    setExpandedInterventionCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  };
  const toggleIntervention = (name: string) => {
    setSelectedInterventions((prev) =>
      prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]
    );
  };

  // Active treatment plan with goals for selected patient
  const { data: activePlanData } = useQuery<{
    plan: any;
    goals: Array<{ id: number; goalNumber: number; description: string; status: string; progressPercentage: number | null; targetDate: string | null; objectives: any[] }>;
    interventions: any[];
  } | null>({
    queryKey: ["/api/patients", selectedPatient, "active-treatment-plan"],
    enabled: !!selectedPatient,
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/patients/${selectedPatient}/active-treatment-plan`);
      return res.json();
    },
  });

  // Mutation to add new therapy to the bank
  const addTherapyMutation = useMutation({
    mutationFn: async (therapyName: string) => {
      const response = await apiRequest("POST", "/api/therapy-bank", { therapyName });
      return response.json();
    },
    onSuccess: (newTherapy: TherapyBank) => {
      queryClient.invalidateQueries({ queryKey: ["/api/therapy-bank"] });
      // Auto-select the newly added therapy
      setSelectedTherapies(prev => [...prev, newTherapy.therapyName]);
      setNewTherapyInput("");
      toast({
        title: "Therapy Added",
        description: `"${newTherapy.therapyName}" has been added to the therapy bank.`,
      });
    },
    onError: (error: any) => {
      const message = error?.message || "Failed to add therapy";
      if (message.includes("already exists")) {
        toast({
          title: "Therapy Already Exists",
          description: "This therapy is already in the bank. You can select it from the list.",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Error",
          description: message,
          variant: "destructive",
        });
      }
    },
  });

  // Handle adding a new therapy (typed in by user)
  const handleAddNewTherapy = () => {
    const trimmed = newTherapyInput.trim();
    if (!trimmed) return;

    // Check if already in local selection
    if (selectedTherapies.some(t => t.toLowerCase() === trimmed.toLowerCase())) {
      toast({
        title: "Already Selected",
        description: "This therapy is already selected.",
      });
      return;
    }

    // Check if already in the bank
    const existsInBank = therapyBank?.some(t => t.therapyName.toLowerCase() === trimmed.toLowerCase());
    if (existsInBank) {
      // Just select it
      setSelectedTherapies(prev => [...prev, trimmed]);
      setNewTherapyInput("");
      return;
    }

    // Add to bank (which will auto-select on success)
    addTherapyMutation.mutate(trimmed);
  };

  // Toggle therapy selection
  const toggleTherapy = (therapyName: string) => {
    setSelectedTherapies(prev =>
      prev.includes(therapyName)
        ? prev.filter(t => t !== therapyName)
        : [...prev, therapyName]
    );
  };

  // Exercise Bank - practice-wide saved exercises for activities
  const { data: exerciseBank, isLoading: exerciseBankLoading } = useQuery<ExerciseBank[]>({
    queryKey: ["/api/exercise-bank"],
    retry: false,
  });

  // Fetch current user's signature for SOAP note signing
  const { data: therapistSignature } = useQuery<{ signature: string | null; name: string; credentials: string } | null>({
    queryKey: ["/api/therapists", user?.id, "signature"],
    queryFn: async () => {
      if (!user?.id) return null;
      try {
        const response = await apiRequest("GET", `/api/therapists/${user.id}/signature`);
        if (!response.ok) return null;
        return response.json();
      } catch {
        return null;
      }
    },
    enabled: !!user?.id,
    retry: false,
  });

  // Mutation to add new exercise to the bank
  const addExerciseMutation = useMutation({
    mutationFn: async ({ exerciseName, category }: { exerciseName: string; category: string }) => {
      const response = await apiRequest("POST", "/api/exercise-bank", { exerciseName, category });
      return response.json();
    },
    onSuccess: (newExercise: ExerciseBank) => {
      queryClient.invalidateQueries({ queryKey: ["/api/exercise-bank"] });
      // Auto-select the newly added exercise
      setSelectedActivities(prev => [...prev, { name: newExercise.exerciseName, assessment: { ...DEFAULT_ACTIVITY_ASSESSMENT } }]);
      // Clear the input for that category
      setNewExerciseInputs(prev => ({ ...prev, [newExercise.category]: "" }));
      toast({
        title: "Exercise Added",
        description: `"${newExercise.exerciseName}" has been added to ${newExercise.category}.`,
      });
    },
    onError: (error: any) => {
      const message = error?.message || "Failed to add exercise";
      if (message.includes("already exists")) {
        toast({
          title: "Exercise Already Exists",
          description: "This exercise is already in the bank. You can select it from the list.",
          variant: "destructive",
        });
      } else {
        toast({
          title: "Error",
          description: message,
          variant: "destructive",
        });
      }
    },
  });

  // Handle adding a new exercise to a category
  const handleAddNewExercise = (category: string) => {
    const trimmed = (newExerciseInputs[category] || "").trim();
    if (!trimmed) return;

    // Check if already in local selection
    if (selectedActivities.some(a => a.name.toLowerCase() === trimmed.toLowerCase())) {
      toast({
        title: "Already Selected",
        description: "This exercise is already selected.",
      });
      return;
    }

    // Check if already in the bank for this category
    const existsInBank = exerciseBank?.some(
      e => e.category === category && e.exerciseName.toLowerCase() === trimmed.toLowerCase()
    );
    if (existsInBank) {
      // Just select it
      setSelectedActivities(prev => [...prev, { name: trimmed, assessment: { ...DEFAULT_ACTIVITY_ASSESSMENT } }]);
      setNewExerciseInputs(prev => ({ ...prev, [category]: "" }));
      return;
    }

    // Add to bank (which will auto-select on success)
    addExerciseMutation.mutate({ exerciseName: trimmed, category });
  };

  // Get custom exercises for a category from the exercise bank
  const getCustomExercisesForCategory = (categoryName: string): string[] => {
    if (!exerciseBank) return [];
    return exerciseBank
      .filter(e => e.category === categoryName)
      .map(e => e.exerciseName);
  };

  // Handle voice/document transcription - populates structured fields
  const handleTranscription = (text: string, method: "voice" | "upload") => {
    const lowerText = text.toLowerCase();

    // Try to detect mood from transcription
    const detectedMood = MOOD_OPTIONS.find(m => lowerText.includes(m.toLowerCase()));
    if (detectedMood) {
      setMood(detectedMood);
    }

    // Try to match activities mentioned in transcription
    const allActivities = ACTIVITY_CATEGORIES.flatMap(cat => cat.activities);
    const matchedActivities = allActivities.filter(activity =>
      lowerText.includes(activity.toLowerCase().split(' – ')[0].toLowerCase())
    );
    if (matchedActivities.length > 0) {
      setSelectedActivities(prev => {
        const existingNames = prev.map(a => a.name);
        const newActivities = matchedActivities
          .filter(name => !existingNames.includes(name))
          .map(name => ({ name, assessment: { ...DEFAULT_ACTIVITY_ASSESSMENT } }));
        return [...prev, ...newActivities];
      });
    }

    // Try to detect assessment keywords
    if (lowerText.includes('improved') || lowerText.includes('progress')) {
      setAssessment(prev => ({ ...prev, performance: 'Improved' }));
    } else if (lowerText.includes('stable') || lowerText.includes('maintained')) {
      setAssessment(prev => ({ ...prev, performance: 'Stable' }));
    }

    if (lowerText.includes('independent')) {
      setAssessment(prev => ({ ...prev, assistance: 'Independent' }));
    } else if (lowerText.includes('minimal assist')) {
      setAssessment(prev => ({ ...prev, assistance: 'Minimal Assist' }));
    } else if (lowerText.includes('verbal cue')) {
      setAssessment(prev => ({ ...prev, assistance: 'Verbal Cues Only' }));
    }

    // Put any unstructured content in caregiver report
    setCaregiverReport(prev => prev ? `${prev}\n\n[${method} input]: ${text}` : `[${method} input]: ${text}`);

    toast({
      title: "Content Imported",
      description: `Extracted ${matchedActivities.length} activities and populated fields from ${method} input.`,
    });

    setShowVoiceInput(false);
  };

  const toggleCategory = (categoryName: string) => {
    setExpandedCategories(prev =>
      prev.includes(categoryName)
        ? prev.filter(c => c !== categoryName)
        : [...prev, categoryName]
    );
  };

  const toggleActivity = (activity: string) => {
    setSelectedActivities(prev => {
      const exists = prev.find(a => a.name === activity);
      if (exists) {
        return prev.filter(a => a.name !== activity);
      } else {
        return [...prev, { name: activity, assessment: { ...DEFAULT_ACTIVITY_ASSESSMENT } }];
      }
    });
  };

  // Update a specific assessment field for an activity
  const updateActivityAssessment = (
    activityName: string,
    field: keyof ActivityAssessment,
    value: string,
  ) => {
    const next = selectedActivities.map(a => a.name === activityName
      ? { ...a, assessment: { ...a.assessment, [field]: value } }
      : a
    );
    setSelectedActivities(next);
    // Deliberately NOT mirrored into the global `assessment` state. The
    // global fields hold only what the therapist set on the global controls;
    // the per-exercise values are derived at request time
    // (buildRequestAssessment) and for display (effectiveAssessment). Review
    // on #471: mirroring made the derived value look typed, so a later
    // Apply to All could never update it (Minimal → Moderate stayed Minimal).
  };

  // Pre-sign documentation check (clinician feedback): pass/warn checklist for
  // skilled-care and medical-necessity elements, plus targeted questions for
  // gaps. Reviewer only — it never writes note content.
  const [docCheck, setDocCheck] = useState<{
    checks: Array<{ item: string; status: 'pass' | 'warn'; detail: string }>;
    questions: string[];
  } | null>(null);
  const [docCheckLoading, setDocCheckLoading] = useState(false);
  const [docCheckError, setDocCheckError] = useState<string | null>(null);

  const runDocCheck = async (): Promise<{
    checks: Array<{ item: string; status: 'pass' | 'warn'; detail: string }>;
    questions: string[];
  } | null> => {
    if (!generatedNote || !selectedPatient) return null;
    setDocCheckLoading(true);
    setDocCheckError(null);
    try {
      const res = await apiRequest('POST', '/api/ai/soap-doc-check', {
        patientId: selectedPatient,
        subjective: generatedNote.subjective,
        objective: generatedNote.objective,
        assessment: generatedNote.assessment,
        plan: generatedNote.plan,
        activityDetails: selectedActivities.map(a => ({ name: a.name, response: a.response })),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Documentation check failed');
      setDocCheck(data);
      return data;
    } catch (e: any) {
      setDocCheckError(e.message || 'Documentation check failed. Please try again.');
      return null;
    } finally {
      setDocCheckLoading(false);
    }
  };

  // Save-time documentation check (clinician-requested): pressing save runs
  // the check and pops findings; the therapist can always save anyway — it is
  // advisory, and a check OUTAGE never blocks saving a note.
  const [docCheckDialogOpen, setDocCheckDialogOpen] = useState(false);

  // Answer weaving (clinician round two): type answers under the check's
  // questions and the AI incorporates exactly those facts into the note.
  // One-level undo keeps the therapist in control of every AI edit.
  const [docCheckAnswers, setDocCheckAnswers] = useState<Record<string, string>>({});
  const [weaving, setWeaving] = useState(false);

  // Sections the therapist has hand-edited since the last generation. Shown
  // as an "Edited by therapist" badge so reviewers can tell therapist text
  // from model text. An edit writes straight into generatedNote, which is
  // what Save, the autosaved draft, the doc-check and the TTS all read — so
  // the edited text is the text that gets stored. Cleared on regeneration.
  const [therapistEditedSections, setTherapistEditedSections] = useState<Set<SoapSectionKey>>(new Set());
  const saveSectionEdit = (key: SoapSectionKey, text: string) => {
    setGeneratedNote((prev) => (prev ? { ...prev, [key]: text } : prev));
    setTherapistEditedSections((prev) => new Set(prev).add(key));
  };
  const [weaveChanges, setWeaveChanges] = useState<Array<{ section: string; summary: string }> | null>(null);
  const weaveBackupRef = useRef<{ subjective: string; objective: string; assessment: string; plan: string } | null>(null);

  const handleWeaveAnswers = async () => {
    if (!docCheck) return;
    const answers = docCheck.questions
      .map((q) => ({ question: q, answer: (docCheckAnswers[q] ?? '').trim() }))
      .filter((a) => a.answer);
    await weaveFacts(answers);
  };

  /** Shared minimal-diff edit path: doc-check answers and the plan-suggestion
   *  Accept button both go through here, so "What the AI changed" + Undo
   *  apply to every AI edit uniformly. */
  const weaveFacts = async (answers: Array<{ question: string; answer: string }>) => {
    if (!generatedNote || !selectedPatient) return;
    if (answers.length === 0) return;
    setWeaving(true);
    try {
      const res = await apiRequest('POST', '/api/ai/soap-weave-answers', {
        patientId: selectedPatient,
        subjective: generatedNote.subjective,
        objective: generatedNote.objective,
        assessment: generatedNote.assessment,
        plan: generatedNote.plan,
        answers,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not weave the answers in.');
      weaveBackupRef.current = {
        subjective: generatedNote.subjective,
        objective: generatedNote.objective,
        assessment: generatedNote.assessment,
        plan: generatedNote.plan,
      };
      setGeneratedNote((prev) =>
        prev
          ? { ...prev, subjective: data.subjective, objective: data.objective, assessment: data.assessment, plan: data.plan }
          : prev,
      );
      setWeaveChanges(data.changes ?? []);
      setDocCheckAnswers({});
      toast({ title: 'Answers woven in', description: 'Review the highlighted sections, then re-check.' });
      // Refresh the checklist against the revised note.
      setTimeout(() => { runDocCheck(); }, 0);
    } catch (e: any) {
      toast({ title: 'Weaving failed', description: e.message, variant: 'destructive' });
    } finally {
      setWeaving(false);
    }
  };

  const undoWeave = () => {
    if (!weaveBackupRef.current) return;
    const backup = weaveBackupRef.current;
    setGeneratedNote((prev) => (prev ? { ...prev, ...backup } : prev));
    weaveBackupRef.current = null;
    setWeaveChanges(null);
    toast({ title: 'Weave undone', description: 'The note is back to the previous version.' });
  };

  // Plan suggested-update card (clinician feature): Accept integrates the
  // change via the weave path (undo + change list included); Dismiss keeps
  // the carried-forward plan and drops the suggestion.
  const planSuggestion = generatedNote ? parsePlanSuggestion(generatedNote.plan) : null;

  const acceptPlanSuggestion = async () => {
    if (!planSuggestion) return;
    await weaveFacts([
      {
        question:
          'The therapist ACCEPTED this suggested plan change. Integrate it into the Plan section as established plan content — remove the "Suggested update:" framing and its motivating-observation sentence from the Plan (the observation already lives in Objective/Assessment).',
        answer: planSuggestion.suggestion,
      },
    ]);
  };

  const dismissPlanSuggestion = () => {
    if (!generatedNote || !planSuggestion) return;
    weaveBackupRef.current = {
      subjective: generatedNote.subjective,
      objective: generatedNote.objective,
      assessment: generatedNote.assessment,
      plan: generatedNote.plan,
    };
    const newPlan = planSuggestion.remainder.trim()
      ? planSuggestion.remainder
      : 'Current plan remains appropriate; no changes recommended.';
    setGeneratedNote((prev) => (prev ? { ...prev, plan: newPlan } : prev));
    setWeaveChanges([{ section: 'plan', summary: 'Removed the suggested update (dismissed by therapist); carried-forward plan kept.' }]);
    toast({ title: 'Suggestion dismissed', description: 'The plan keeps its carried-forward content. Undo is available.' });
  };

  // Every Save goes through here. A save operation is recorded for the
  // signed-in user; if that id is not known the note is not sent at all,
  // rather than saved under a placeholder identity.
  const startSave = () => {
    if (!saveUserId) {
      toast({ title: "Note not saved", description: SOAP_SAVE_BLOCKED_NO_USER, variant: "destructive" });
      return;
    }
    createSoapNoteMutation.mutate();
  };

  const handleSaveWithDocCheck = async () => {
    if (savedNoteInfo || createSoapNoteMutation.isPending) return;
    if (!saveUserId) {
      startSave();
      return;
    }
    const result = await runDocCheck();
    if (!result) {
      // Check unavailable — advisory feature must not stand between a
      // therapist and saving their note.
      startSave();
      return;
    }
    if (result.checks.every((c) => c.status === 'pass')) {
      toast({ title: 'Documentation check passed', description: 'All elements present — saving.' });
      startSave();
      return;
    }
    setDocCheckDialogOpen(true);
  };

  /** passes/total → strength label + color, à la password meters. */
  const docCheckStrength = (checks: Array<{ status: 'pass' | 'warn' }>) => {
    const total = checks.length || 1;
    const passes = checks.filter((c) => c.status === 'pass').length;
    const pct = Math.round((passes / total) * 100);
    if (pct === 100) return { pct, label: 'Strong', bar: 'bg-green-500', text: 'text-green-700' };
    if (pct >= 70) return { pct, label: 'Good', bar: 'bg-lime-500', text: 'text-lime-700' };
    if (pct >= 50) return { pct, label: 'Fair', bar: 'bg-amber-500', text: 'text-amber-700' };
    return { pct, label: 'Needs work', bar: 'bg-red-500', text: 'text-red-700' };
  };

  /**
   * Therapist changed a per-activity CPT code (Kelli's hard condition: every
   * suggested code is editable). The pairings are the single source of truth,
   * so the aggregate billing codes, time blocks, and total are re-derived
   * from them — the Objective pairing and the billing output can never
   * contradict each other.
   */
  const updateActivityPairingCode = (activity: string, newCode: string) => {
    setGeneratedNote((prev) => {
      if (!prev || !prev.activityCptPairings) return prev;
      const catalogEntry = cptCodes?.find((c) => c.code === newCode);
      const pairings = prev.activityCptPairings.map((p) =>
        p.activity === activity
          ? {
              ...p,
              code: newCode,
              name: cptNameFor(newCode, catalogEntry?.description ?? undefined),
              rationale: "Code selected by the treating therapist.",
              source: "therapist" as const,
            }
          : p,
      );
      const totalUnits =
        (prev.cptCodes || []).reduce((sum, c) => sum + c.units, 0) ||
        Math.max(Math.floor(duration / 15), 1);
      const reconciled = reconcileCptCodesWithPairings(
        pairings,
        prev.cptCodes || [],
        ratePerUnit,
        totalUnits,
      );
      // Rebuild the per-15-minute blocks from the reconciled aggregate.
      const timeBlocks: NonNullable<typeof prev.timeBlocks> = [];
      let blockNumber = 1;
      for (const code of reconciled) {
        for (let i = 0; i < code.units; i++) {
          timeBlocks.push({
            blockNumber,
            startMinute: (blockNumber - 1) * 15,
            endMinute: blockNumber * 15,
            code: code.code,
            codeName: code.name,
            rate: ratePerUnit,
            activities: code.activitiesAssigned.slice(0, 3),
          });
          blockNumber++;
        }
      }
      return {
        ...prev,
        activityCptPairings: pairings,
        cptCodes: reconciled,
        timeBlocks,
        totalReimbursement: reconciled.reduce((sum, c) => sum + c.reimbursement, 0),
      };
    });
  };

  const updateActivityResponse = (activityName: string, value: string) => {
    setSelectedActivities(prev =>
      prev.map(a => a.name === activityName ? { ...a, response: value } : a)
    );
  };

  // Apply assessment to all activities
  const applyAssessmentToAll = () => {
    // Check if at least one field is set
    const hasValue = Object.values(applyToAllAssessment).some(v => v !== "");
    if (!hasValue) return;
    const applied = applyRatingsToAllActivities(selectedActivities, applyToAllAssessment);
    setSelectedActivities(applied);
    // Not mirrored into the global `assessment` state (see
    // updateActivityAssessment): the generate request derives a blank global
    // field from these per-exercise values every time, so a second Apply to
    // All with a different level is what gets sent.
  };

  // Helper to check if activity is selected
  const isActivitySelected = (activity: string) => {
    return selectedActivities.some(a => a.name === activity);
  };

  // Get patient info
  const patient = patients?.find(p => p.id === selectedPatient);

  // Required inputs still missing; the Generate button lists them instead of
  // just being disabled.
  const missingRequiredFields = getMissingRequiredFields({
    hasPatient: !!(selectedPatient || (isNewPatient && newPatientData.firstName.trim())),
    activityCount: selectedActivities.length,
    nextSessionFocus,
  });

  // AI Generation - Calls the real AI backend service
  const generateNoteAndCodes = async () => {
    const hasPatient = selectedPatient || (isNewPatient && newPatientData.firstName.trim());
    if (!hasPatient || selectedActivities.length === 0) {
      toast({
        title: "Missing Information",
        description: "Please select a patient and at least one activity.",
        variant: "destructive",
      });
      return;
    }

    if (duration < 15) {
      toast({
        title: "Invalid Duration",
        description: "Session duration must be at least 15 minutes.",
        variant: "destructive",
      });
      return;
    }

    if (!nextSessionFocus.trim()) {
      toast({
        title: "Missing Information",
        description: "Please enter the Next Session Focus.",
        variant: "destructive",
      });
      return;
    }

    setIsGenerating(true);
    setStreamPreview("");

    try {
      // Stream the generation so the note materializes live in the preview
      // pane. streamRequest adds `stream: true`; if the server answers with
      // plain JSON instead (back-compat / error), the body still arrives via
      // onDone / onError, so this one path covers both.
      let received = false;
      let raw = "";
      await streamRequest(
        "/api/ai/generate-soap-billing",
        {
          patientId: selectedPatient || 0,
          activities: selectedActivities.map(a => a.name), // Activity names for backward compatibility
          activityAssessments: selectedActivities, // Full activity objects with assessments
          additionalTherapies: selectedTherapies.length > 0 ? selectedTherapies : undefined,
          interventions: selectedInterventions.length > 0 ? selectedInterventions : undefined,
          // Do NOT substitute plausible-sounding defaults for blank fields here
          // (e.g. motorPlanning: "Mild Difficulty" when the therapist left it
          // unset). The AI prompt can't tell a real observation from a client
          // placeholder -- it faithfully narrates whatever arrives as fact,
          // so a fake default here becomes a fabricated clinical finding in
          // the generated note. Send blanks as empty strings; the prompt
          // builder (aiSoapBillingService.ts) turns an empty field into an
          // explicit "not assessed" instruction instead of a stated fact.
          mood: mood,
          caregiverReport: caregiverReport || undefined,
          duration,
          sessionType,
          location,
          // Global ratings, with any blank field filled from the per-exercise
          // ratings when every rated exercise agrees (buildRequestAssessment).
          // The per-exercise ratings themselves travel in activityAssessments.
          assessment: buildRequestAssessment(assessment, selectedActivities),
          planNextSteps: planNextSteps,
          nextSessionFocus: nextSessionFocus,
          homeProgram: homeProgram || undefined,
          ratePerUnit: ratePerUnit, // Manual rate override
          ...(isDemoPractice && forceFallback ? { forceFallback: true } : {}),
        },
        {
          onDelta: (t) => {
            raw += t;
            setStreamPreview(extractSoapPreview(raw));
          },
          onError: (data) => {
            throw new Error(
              (data && typeof data.message === "string" && data.message) ||
                "Unable to generate note. Please try again.",
            );
          },
          onDone: (aiResponse: {
            subjective: string;
            objective: string;
            assessment: string;
            plan: string;
            cptCodes: Array<{
              code: string;
              name: string;
              units: number;
              rationale: string;
              reimbursement: number;
              activitiesAssigned?: string[];
            }>;
            activityCptPairings?: ActivityCptPairing[];
            timeBlocks: Array<{
              blockNumber: number;
              startMinute: number;
              endMinute: number;
              code: string;
              codeName: string;
              rate: number;
              activities: string[];
            }>;
            totalReimbursement: number;
            billingRationale: string;
            auditNotes: string[];
            generationMode?: "ai" | "fallback";
          }) => {
            received = true;
            setGeneratedNote({
              subjective: aiResponse.subjective || "",
              objective: aiResponse.objective || "",
              assessment: aiResponse.assessment || "",
              plan: aiResponse.plan || "",
              cptCodes: aiResponse.cptCodes || [],
              activityCptPairings: aiResponse.activityCptPairings || [],
              timeBlocks: aiResponse.timeBlocks || [],
              totalReimbursement: aiResponse.totalReimbursement || 0,
              billingRationale: aiResponse.billingRationale || "",
              auditNotes: aiResponse.auditNotes || [],
              generationMode: aiResponse.generationMode || "ai"
            });
            setTherapistEditedSections(new Set());
            generatedNoteForPatientRef.current = selectedPatient;

            toast({
              title: "AI Generated Note & Codes",
              description: isAdmin
                ? `Generated SOAP note with ${(aiResponse.cptCodes || []).length} suggested CPT codes. Est. reimbursement: $${(aiResponse.totalReimbursement || 0).toFixed(2)}`
                : `Generated SOAP note with ${(aiResponse.cptCodes || []).length} suggested CPT codes.`,
            });
          },
        },
      );

      if (!received) {
        throw new Error("The connection dropped before the note finished. Please try again.");
      }

    } catch (error) {
      console.error("AI generation error:", error);
      toast({
        title: "Generation Failed",
        description: error instanceof Error ? error.message : "Unable to generate note. Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsGenerating(false);
      setStreamPreview("");
    }
  };

  const createSoapNoteMutation = useMutation({
    onMutate: () => {
      saveInFlightRef.current = true;
      setSaveIssue(null);
    },
    onSettled: () => {
      saveInFlightRef.current = false;
    },
    mutationFn: async () => {
      saveRequestSentRef.current = false;
      saveOperationKeyRef.current = null;
      if (!generatedNote || (!selectedPatient && !isNewPatient)) return;

      let patientId = selectedPatient;

      // If creating a new patient, do that first
      if (isNewPatient && newPatientData.firstName.trim() && newPatientData.lastName.trim()) {
        const res = await apiRequest("POST", "/api/patients", {
          firstName: newPatientData.firstName.trim(),
          lastName: newPatientData.lastName.trim(),
        });
        const newPatient = await res.json();
        patientId = newPatient.id;
        setSelectedPatient(patientId);
        setIsNewPatient(false);
        setNewPatientData({ firstName: "", lastName: "" });
        queryClient.invalidateQueries({ queryKey: ["/api/patients"] });
      }

      if (!patientId) return;

      const primaryCode = generatedNote.cptCodes[0]?.code || "97530";

      // A treatment session row stores exactly one CPT code, but the AI may
      // suggest several (e.g. 97530 + 97112). Only this primary code's own
      // units are billed -- summing every suggested code's units onto this
      // one code would bill units that were actually performed under a
      // DIFFERENT procedure, inflating this code's billed count beyond what
      // was done. That's a real billing-accuracy/upcoding risk, not just a
      // display mismatch, so the conservative fix is to bill only what this
      // code's own units support, not the combined total across all codes.
      // (The other suggested codes' time isn't billed by this flow today --
      // see the generate-claim follow-up for making that explicit to the user.)
      // One Save click is one operation. Its key is minted (and written to
      // sessionStorage) before the request leaves and is sent again on every
      // repeat -- an automatic retry, pressing Save again after an unconfirmed
      // outcome, or a save after reloading the tab -- so a repeat returns the
      // note the first request stored instead of storing a second one.
      // If this user already has a stored operation for this patient -- its
      // outcome unknown, or already confirmed -- that same key is sent again;
      // a new one is minted only when there is none.
      if (!saveUserId) {
        // startSave() does not get this far without a user id. A 4xx-shaped
        // error is not retried.
        throw new Error('401: {"message":"Sign-in not confirmed"}');
      }
      const { operationKey } = beginSoapSaveOperation({ userId: saveUserId, patientId });
      saveOperationKeyRef.current = operationKey;

      // The session, the note and the draft claim are stored by ONE request.
      // The server files the session under the signed-in user's practice and
      // records the signed-in user as treating therapist.
      const saveBody = {
        operationKey,
        patientId,
        session: {
          sessionDate,
          duration,
          cptCodeId: cptCodes?.find(c => c.code === primaryCode)?.id || 1,
          icd10CodeId: 1,
          units: generatedNote.cptCodes?.[0]?.units || 1,
          notes: `SUBJECTIVE:\n${generatedNote.subjective}\n\nOBJECTIVE:\n${generatedNote.objective}\n\nASSESSMENT:\n${generatedNote.assessment}\n\nPLAN:\n${generatedNote.plan}`,
          status: "completed",
          dataSource: "ai_generated",
        },
        note: {
          subjective: generatedNote.subjective,
          objective: generatedNote.objective,
          assessment: generatedNote.assessment,
          plan: generatedNote.plan,
          location,
          sessionType: "individual",
          dataSource: "ai_generated",
          aiSuggestedCptCodes: generatedNote.cptCodes || [],
          // Persist the picked intervention names alongside the note so the
          // chart history shows them and analytics can later count usage.
          interventions: selectedInterventions.length > 0 ? selectedInterventions : undefined,
        },
      };

      // Save the note, then link any tracked goal progress to it. A failed
      // note save throws (onError below); a rejected link request does not --
      // the note is already stored -- and comes back as a goalLinkStatus of
      // its own. The page then says so instead of reporting a plain "Saved".
      // The link request carries the same operation key, so sending it again
      // cannot link the goals twice.
      const { savedSoapNote, goalLinkStatus } = await saveNoteThenLinkGoals(
        async () => {
          saveRequestSentRef.current = true;
          try {
            const saved = await (await apiRequest("POST", "/api/soap-notes/save", saveBody)).json();
            markSoapNoteSaved(operationKey, saved.soapNoteId);
            return { id: saved.soapNoteId as number, sessionId: saved.sessionId as number, operationKey };
          } catch (error) {
            // An attempt with no usable answer leaves the outcome open, and
            // that stays true even if a later attempt is refused outright.
            const failure = classifySoapSaveError(error);
            if (failure.kind === "unconfirmed" || failure.kind === "in_progress") {
              markSoapSaveUnconfirmed(operationKey);
            }
            throw error;
          }
        },
        (url, body) => apiRequest("POST", url, body),
        goalProgressEntries,
        operationKey,
      );
      // The outcome of the link step is recorded on the stored operation. The
      // operation itself is kept either way: it is what lets a reload show
      // this note as saved, and what the links are retried with.
      settleSoapSaveGoalLinks(operationKey, goalLinkStatus);
      const session = { id: savedSoapNote.sessionId };

      // Auto-generate claim for the session
      try {
        const claimResponse = await apiRequest("POST", `/api/sessions/${session.id}/generate-claim`, {});
        // The endpoint returns { message, claim, lineItems, superbillDetails }
        // -- the claim itself is nested under .claim, not the response body
        // directly. Reading claimNumber/totalAmount off the unwrapped body
        // (as this used to) silently rendered "Claim undefined created for
        // $undefined" in the success toast below.
        const claimResult = await claimResponse.json();
        return { session, claim: claimResult.claim, superbillDetails: claimResult.superbillDetails, savedSoapNote, goalLinkStatus };
      } catch (claimError) {
        // Claim generation failed but SOAP note saved - return session only
        console.error("Auto-claim generation failed:", claimError);
        return { session, claim: null, superbillDetails: null, savedSoapNote, goalLinkStatus };
      }
    },
    onSuccess: (result) => {
      const hasClaim = result?.claim && !result.claim.error;
      const sb = result?.superbillDetails;
      // Multi-code claims (sb.lineItems) have no single cptCode/units/rate to
      // name -- summarize by procedure count instead.
      const claimNumber = result?.claim?.claimNumber;
      const claimDescription = sb?.lineItems?.length > 1
        ? `Claim ${claimNumber}: ${sb.lineItems.length} procedure codes (${sb.lineItems.map((li: any) => li.cptCode).join(', ')}) totaling $${sb.totalAmount}. Ready for submission.`
        : sb
          ? `Claim ${claimNumber}: ${sb.units} unit(s) of ${sb.cptCode} at $${Number(sb.rate).toFixed(2)}/unit = $${sb.totalAmount}. Ready for submission.`
          : `Claim ${claimNumber} created for $${result?.claim?.totalAmount}. Ready for submission.`;
      const goalLinkStatus: GoalLinkStatus = result?.goalLinkStatus ?? "none";
      const saveMessages = describeSoapSave({ goalLinkStatus, hasClaim: !!hasClaim });
      if (saveMessages.goalLinkWarning) {
        // The toast is transient; the lasting warning is rendered from
        // savedNoteInfo (banner + next to the save button).
        toast({
          title: saveMessages.toastTitle,
          description: saveMessages.goalLinkWarning ?? undefined,
          variant: "destructive",
        });
      } else {
        toast({
          title: saveMessages.toastTitle,
          description: hasClaim ? claimDescription : "Session documented. Claim can be generated from the Claims page.",
        });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/soap-notes"] });
      queryClient.invalidateQueries({ queryKey: ["/api/sessions"] });
      queryClient.invalidateQueries({ queryKey: ["/api/claims"] });
      // Clear saved draft so a future refresh doesn't re-populate old data.
      sessionStorage.removeItem(STORAGE_KEY);
      void clearDraft();
      // Record the saved-note info so the confirmation banner can render.
      // Form state is intentionally kept populated so the therapist can
      // review what they just saved; "Start new note" explicitly clears it.
      const patientName = patients?.find(p => p.id === selectedPatient);
      setSavedNoteInfo({
        soapNoteId: result?.savedSoapNote?.id ?? null,
        claimNumber: hasClaim ? result.claim.claimNumber : null,
        claimAmount: hasClaim ? result.claim.totalAmount : null,
        patientName: patientName ? `${patientName.firstName} ${patientName.lastName}` : null,
        goalLinkStatus,
        operationKey: result?.savedSoapNote?.operationKey ?? null,
      });
    },
    onError: (error) => {
      if (!saveRequestSentRef.current) {
        // Failed before the save request was sent (creating the patient).
        toast({
          title: "Error",
          description: "Failed to save SOAP note.",
          variant: "destructive",
        });
        return;
      }
      // If an earlier attempt of this same operation got no usable answer,
      // a later outright refusal does not settle whether that attempt saved.
      const operationKey = saveOperationKeyRef.current;
      const entry = operationKey ? findSoapSaveOperationByKey(operationKey) : null;
      const failure = classifySoapSaveError(error, {
        earlierAttemptUnconfirmed: entry?.noteStatus === "unconfirmed",
      });
      const messages = describeSoapSaveFailure(failure);
      setSaveIssue({ ...failure, operationKey, patientId: entry?.patientId ?? selectedPatient ?? null });
      if (failure.kind === "key_unavailable") {
        // The server will not use this key for this request. One cause is
        // that the session is no longer the user this page loaded with, so
        // ask again who is signed in; the notice then says so when the
        // stored request belongs to someone else.
        queryClient.invalidateQueries({ queryKey: ["/api/auth/user"] });
      }
      toast({
        title: messages.title,
        description: messages.message,
        variant: "destructive",
      });
    },
  });

  // Send the goal links of the saved note again, with the operation key of
  // its save. The same selection cannot be linked twice; a corrected
  // selection is accepted when the earlier one was refused.
  const retryGoalLinks = async () => {
    if (!savedNoteInfo?.soapNoteId || !savedNoteInfo.operationKey || retryingGoalLinks) return;
    if (goalProgressEntries.length === 0) return;
    const { soapNoteId, operationKey } = savedNoteInfo;
    setRetryingGoalLinks(true);
    try {
      const goalLinkStatus = await linkGoalProgress(
        (url, body) => apiRequest("POST", url, body),
        soapNoteId,
        goalProgressEntries,
        operationKey,
      );
      settleSoapSaveGoalLinks(operationKey, goalLinkStatus);
      setSavedNoteInfo((prev) => (prev ? { ...prev, goalLinkStatus } : prev));
      const messages = describeSoapSave({ goalLinkStatus, hasClaim: !!savedNoteInfo.claimNumber });
      toast({
        title: messages.goalLinkWarning ? messages.toastTitle : "Goal links saved",
        description: messages.goalLinkWarning ?? undefined,
        variant: messages.goalLinkWarning ? "destructive" : undefined,
      });
    } finally {
      setRetryingGoalLinks(false);
    }
  };

  // Explicit choice, offered only after the server has definitely answered
  // that this form's note was saved with different content or was removed:
  // drop the operation key and save what is on screen as a separate note.
  const saveAsSeparateNote = () => {
    if (!saveIssue || !saveIssueMessages?.offerSeparateSave || createSoapNoteMutation.isPending) return;
    if (saveIssue.operationKey) discardSoapSaveOperation(saveIssue.operationKey);
    setSaveIssue(null);
    startSave();
  };

  // After the server refused a save request outright, its stored entry can
  // always be discarded -- whether or not it was minted for the user and
  // patient on screen -- but only by this explicit action, and only after a
  // confirmation that says the earlier save could not be re-checked. Only
  // that one entry is removed; the next Save mints a new key.
  const refusedSaveEntry =
    saveIssue?.kind === "key_unavailable" && saveIssue.operationKey
      ? findSoapSaveOperationByKey(saveIssue.operationKey)
      : null;
  const refusedSaveIdsDiffer = soapSaveOperationMismatch(refusedSaveEntry, {
    userId: saveUserId,
    patientId: selectedPatient,
  });
  const discardRefusedSave = () => {
    if (!refusedSaveEntry || createSoapNoteMutation.isPending) return;
    if (!window.confirm(SOAP_SAVE_DISCARD_CONFIRM)) return;
    discardSoapSaveOperation(refusedSaveEntry.operationKey);
    setSaveIssue(null);
    toast({
      title: "Save request discarded",
      description: "Nothing was saved. Press Save to save this note with a fresh save request.",
    });
  };

  if (patientsLoading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="text-center">
          <Loader2 className="w-8 h-8 animate-spin mx-auto mb-4 text-blue-600" />
          <p className="text-muted-foreground">Loading...</p>
        </div>
      </div>
    );
  }

  if (!patients || patients.length === 0) {
    return (
      <div className="min-h-screen bg-slate-50 p-8">
        <Card className="max-w-md mx-auto">
          <CardHeader>
            <CardTitle>No Patients Found</CardTitle>
            <CardDescription>Add patients before creating SOAP notes.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => window.location.href = '/intake'} className="w-full">
              Add New Patient
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const totalReimbursement = generatedNote?.cptCodes?.reduce((sum, c) => sum + c.reimbursement, 0) || 0;

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="p-4 pt-16 pb-20 md:p-6 md:pt-6 md:pb-6 max-w-7xl mx-auto">
        {/* Header */}
        <div className="mb-6 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
              <FileText className="w-6 h-6 text-blue-600" />
              SOAP Notes
            </h1>
            <p className="text-muted-foreground mt-1">
              Pediatric OT documentation: select activities performed &rarr; AI drafts the note and suggests billing codes for your review
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => setShowVoiceInput(!showVoiceInput)}
            data-testid="button-toggle-voice-input"
          >
            <Mic className="w-4 h-4 mr-2" />
            Voice & Upload
          </Button>
        </div>

        <AiDisclaimerBanner />

        {/* A save whose outcome is still open, read back from the stored save
            operation (after a reload, or on returning to this patient). The
            full notice with its actions sits next to the Save button; that
            only exists once a note is on screen, so until then it is said
            here. */}
        {saveIssue && saveIssueMessages && !savedNoteInfo && !generatedNote && (
          <div
            className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900"
            role="alert"
            data-testid="save-issue-banner"
            data-save-issue={saveIssue.kind}
          >
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">{saveIssueMessages.title}</div>
                <div className="mt-0.5">{saveIssueMessages.message}</div>
              </div>
            </div>
          </div>
        )}

        {/* Post-save confirmation banner. When the note saved but its goal
            links could not be confirmed, this is a warning, not a plain confirmation, and it
            stays until the user starts a new note. */}
        {savedNoteInfo && (
          <div
            className={`mb-6 rounded-lg border p-4 ${
              savedSaveMessages?.goalLinkWarning ? "border-amber-300 bg-amber-50" : "border-green-200 bg-green-50"
            }`}
            data-testid="saved-note-banner"
          >
            <div className="flex items-start gap-3 flex-wrap">
              {savedSaveMessages?.goalLinkWarning ? (
                <AlertTriangle className="w-5 h-5 text-amber-600 flex-shrink-0 mt-0.5" />
              ) : (
                <CheckCircle className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" />
              )}
              <div className="flex-1 min-w-[220px]">
                <div className={`text-sm font-semibold ${savedSaveMessages?.goalLinkWarning ? "text-amber-900" : "text-green-800"}`}>
                  {savedSaveMessages?.bannerTitle}
                  {savedNotePatientName ? ` — ${savedNotePatientName}` : ""}
                </div>
                {savedSaveMessages?.goalLinkWarning && (
                  <div className="text-sm text-amber-900 mt-1" role="alert" data-testid="goal-link-warning">
                    {savedSaveMessages.goalLinkWarning}
                  </div>
                )}
                <div
                  className={`text-xs mt-0.5 ${savedSaveMessages?.goalLinkWarning ? "text-amber-800" : "text-green-700"}`}
                  data-testid={savedNoteInfo.restored ? "saved-note-restored" : undefined}
                >
                  {savedNoteInfo.restored
                    ? RESTORED_SAVED_NOTE_MESSAGE
                    : savedNoteInfo.claimNumber
                      ? `Claim ${savedNoteInfo.claimNumber} created for $${savedNoteInfo.claimAmount}. Ready for submission.`
                      : "Session documented. Claim can be generated from the Claims page."}
                </div>
                {goalLinksCanRetry(savedNoteInfo.goalLinkStatus) && goalProgressEntries.length === 0 && (
                  <div className="text-xs text-amber-800 mt-1" data-testid="retry-goal-links-hint">
                    {GOAL_LINKS_RETRY_AFTER_RELOAD_HINT}
                  </div>
                )}
              </div>
              <div className="flex gap-2">
                {goalLinksCanRetry(savedNoteInfo.goalLinkStatus) && savedNoteInfo.soapNoteId && savedNoteInfo.operationKey && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={retryGoalLinks}
                    disabled={retryingGoalLinks || goalProgressEntries.length === 0}
                    title="Sends the goal links for this saved note again. The same links are never added twice."
                    data-testid="button-retry-goal-links"
                  >
                    {retryingGoalLinks ? "Checking goal links..." : "Retry goal links"}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    document
                      .getElementById("generated-note-section")
                      ?.scrollIntoView({ behavior: "smooth", block: "start" });
                  }}
                  data-testid="button-view-saved-note"
                >
                  View saved note
                </Button>
                <Button
                  size="sm"
                  onClick={() => {
                    // While the goal links of the saved note are unconfirmed,
                    // starting over gives up the only safe way to retry them.
                    if (
                      savedNoteInfo.goalLinkStatus === "unconfirmed" &&
                      !window.confirm(START_NEW_NOTE_LINKS_UNCONFIRMED_CONFIRM)
                    ) {
                      return;
                    }
                    setSelectedPatient(null);
                    setMood("");
                    setCaregiverReport("");
                    setSelectedActivities([]);
                    setSelectedTherapies([]);
                    setAssessment({
                      performance: "",
                      assistance: "",
                      strength: "",
                      motorPlanning: "",
                      sensoryRegulation: "",
                    });
                    setPlanNextSteps("");
                    setNextSessionFocus("");
                    setHomeProgram("");
                    setGoalProgressEntries([]);
                    setGeneratedNote(null);
                    generatedNoteForPatientRef.current = null;
                    setSavedNoteInfo(null);
                    // A new note is a new operation: the stored operation of
                    // the note just left is removed, and only that one.
                    if (savedNoteInfo.operationKey) discardSoapSaveOperation(savedNoteInfo.operationKey);
                    setSaveIssue(null);
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                  data-testid="button-start-new-note"
                >
                  Start new note
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Voice Input Section */}
        {showVoiceInput && (
          <Card className="mb-6">
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Voice Dictation & Document Upload</CardTitle>
              <CardDescription>
                Dictate session notes or upload documents. AI will extract activities, mood, and assessment data.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <VoiceInput
                onTranscription={handleTranscription}
                disabled={!selectedPatient && !(isNewPatient && newPatientData.firstName.trim())}
              />
              {!selectedPatient && !(isNewPatient && newPatientData.firstName.trim()) && (
                <p className="text-sm text-amber-600 mt-2">Please select a patient first.</p>
              )}
            </CardContent>
          </Card>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Left Column - Input */}
          <div className="lg:col-span-2 space-y-4">

            {/* Session Info Card */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base">Session Information</CardTitle>
              </CardHeader>
              <CardContent>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                  <div>
                    <Label className="text-xs text-muted-foreground">Patient</Label>
                    {isNewPatient ? (
                      <div className="mt-1 space-y-1">
                        <div className="flex gap-1">
                          <Input
                            placeholder="First"
                            value={newPatientData.firstName}
                            onChange={(e) => setNewPatientData({ ...newPatientData, firstName: e.target.value })}
                            className="h-9 text-sm"
                          />
                          <Input
                            placeholder="Last"
                            value={newPatientData.lastName}
                            onChange={(e) => setNewPatientData({ ...newPatientData, lastName: e.target.value })}
                            className="h-9 text-sm"
                          />
                        </div>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-xs h-6 px-1"
                          onClick={() => {
                            setIsNewPatient(false);
                            setNewPatientData({ firstName: "", lastName: "" });
                          }}
                        >
                          Select existing
                        </Button>
                      </div>
                    ) : (
                      <Popover open={patientSearchOpen} onOpenChange={setPatientSearchOpen}>
                        <PopoverTrigger asChild>
                          <Button
                            variant="outline"
                            role="combobox"
                            aria-expanded={patientSearchOpen}
                            className="w-full justify-between font-normal mt-1 h-9 text-sm"
                          >
                            {selectedPatient
                              ? (() => {
                                  const p = patients?.find((p: any) => p.id === selectedPatient);
                                  return p ? `${p.firstName} ${p.lastName}` : "Select";
                                })()
                              : "Search patient..."}
                            <ChevronsUpDown className="ml-2 h-3 w-3 shrink-0 opacity-50" />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
                          <Command>
                            <CommandInput
                              placeholder="Type a name to search..."
                              value={patientSearch}
                              onValueChange={setPatientSearch}
                            />
                            <CommandList>
                              <CommandEmpty>
                                <div className="text-center py-2 space-y-2">
                                  {patientSearch.trim() && (
                                    <Button
                                      type="button"
                                      variant="default"
                                      size="sm"
                                      className="w-full"
                                      onClick={() => {
                                        const parts = patientSearch.trim().split(/\s+/);
                                        const firstName = parts[0] || "";
                                        const lastName = parts.slice(1).join(" ") || "";
                                        setIsNewPatient(true);
                                        setNewPatientData({ firstName, lastName });
                                        setSelectedPatient(null);
                                        setPatientSearchOpen(false);
                                        setPatientSearch("");
                                      }}
                                    >
                                      <Plus className="mr-1 h-3 w-3" />
                                      Create new patient: "{patientSearch.trim()}"
                                    </Button>
                                  )}
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                      setIsNewPatient(true);
                                      setPatientSearchOpen(false);
                                      setPatientSearch("");
                                    }}
                                  >
                                    <Plus className="mr-1 h-3 w-3" />
                                    Add New Patient Manually
                                  </Button>
                                </div>
                              </CommandEmpty>
                              <CommandGroup>
                                {patients?.map((p: any) => (
                                  <CommandItem
                                    key={p.id}
                                    value={`${p.firstName} ${p.lastName}`}
                                    onSelect={() => {
                                      setSelectedPatient(p.id);
                                      setPatientSearchOpen(false);
                                    }}
                                  >
                                    <Check
                                      className={`mr-2 h-4 w-4 ${
                                        selectedPatient === p.id ? "opacity-100" : "opacity-0"
                                      }`}
                                    />
                                    {p.firstName} {p.lastName}
                                  </CommandItem>
                                ))}
                              </CommandGroup>
                            </CommandList>
                          </Command>
                        </PopoverContent>
                      </Popover>
                    )}
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Date</Label>
                    <Input
                      type="date"
                      value={sessionDate}
                      onChange={(e) => setSessionDate(e.target.value)}
                      className="mt-1"
                    />
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Duration</Label>
                    <Select value={duration.toString()} onValueChange={(v) => setDuration(parseInt(v))}>
                      <SelectTrigger className="mt-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="30">30 min (2 units)</SelectItem>
                        <SelectItem value="45">45 min (3 units)</SelectItem>
                        <SelectItem value="60">60 min (4 units)</SelectItem>
                        <SelectItem value="90">90 min (6 units)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Session Type</Label>
                    <Select value={sessionType} onValueChange={(v) => {
                      setSessionType(v);
                      // Rate follows the session type via the practice-rate
                      // effect above (practice charge when configured, else
                      // the flat estimate) unless the admin typed one.
                    }}>
                      <SelectTrigger className="mt-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="treatment">Treatment Session</SelectItem>
                        <SelectItem value="initial_eval">Initial Evaluation ($550)</SelectItem>
                        <SelectItem value="re_eval">Re-Evaluation ($400)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Location</Label>
                    <Select value={location} onValueChange={setLocation}>
                      <SelectTrigger className="mt-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="Sensory Gym">Sensory Gym</SelectItem>
                        <SelectItem value="Clinic Room">Clinic Room</SelectItem>
                        <SelectItem value="Home Visit">Home Visit</SelectItem>
                        <SelectItem value="School">School</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {isAdmin && (
                    <div>
                      <Label className="text-xs text-muted-foreground">Rate/Unit ($)</Label>
                      <Input
                        type="number"
                        value={ratePerUnit}
                        onChange={(e) => {
                          // Empty or 0 means "no manual rate": fall back to the
                          // derived practice rate rather than pinning the flat
                          // estimate as "Entered manually" (review on #471).
                          const typed = parseFloat(e.target.value);
                          if (!Number.isFinite(typed) || typed <= 0) {
                            setRateTouched(false);
                            setRatePerUnit(derivePracticeUnitRate(cptCodes, sessionType).rate);
                          } else {
                            setRateTouched(true);
                            setRatePerUnit(typed);
                          }
                        }}
                        className="mt-1"
                        min={0}
                        step={0.01}
                        data-testid="input-rate-per-unit"
                      />
                      <p className="text-[10px] text-muted-foreground mt-1" data-testid="rate-per-unit-source">
                        {rateTouched ? "Entered manually" : describeUnitRate(derivePracticeUnitRate(cptCodes, sessionType))}
                      </p>
                    </div>
                  )}
                </div>

                {/* Pre-charting: prior session SOAP notes for the chosen patient.
                    Renders nothing if no patient selected. Reviewer ask: lets the
                    therapist see context before documenting today's session. */}
                {selectedPatient && (
                  <div className="mt-3">
                    <PriorSessionNotesPanel patientId={selectedPatient} limit={5} />
                  </div>
                )}

                {/* Billing Summary - Admin Only. This is a rough pre-generation
                    guide only -- a flat rate over the full session duration,
                    before the AI has determined the actual codes/units for
                    this visit (which may split across multiple codes at their
                    own practice rates, or use fewer units than available).
                    Hidden once a note exists: the accurate, per-code total in
                    "Suggested Billing Codes" below replaces it -- showing both
                    at once left two unreconciled dollar figures on screen at
                    the same time (a flat pre-generation guess next to the
                    real per-code total), which is worse than showing neither
                    until the real number exists. */}
                {isAdmin && !generatedNote && (
                  <div className="mt-3 p-3 bg-green-50 rounded-lg border border-green-200">
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-muted-foreground">
                        {Math.floor(duration / 15)} units × ${ratePerUnit.toFixed(2)}/unit
                      </span>
                      <span className="font-bold text-green-700">
                        Rough Est.: ${(Math.floor(duration / 15) * ratePerUnit).toFixed(2)}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                      A starting guide based on full session duration -- the actual billed amount (per code, at your practice's configured rates) will appear after you generate the note.
                    </p>
                  </div>
                )}

                {patient && (
                  <div className="mt-3 p-2 bg-blue-50 rounded-lg flex items-center gap-2">
                    <Badge variant="outline" className="text-xs">
                      {patient.insuranceProvider}
                    </Badge>
                    <span className="text-xs text-muted-foreground">
                      Policy: {patient.policyNumber}
                    </span>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Subjective Card */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <span className="w-6 h-6 rounded bg-blue-100 text-blue-700 flex items-center justify-center text-sm font-bold">S</span>
                  Subjective
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div>
                  <Label className="text-xs text-muted-foreground">Mood/Behavior</Label>
                  <Select value={mood} onValueChange={setMood}>
                    <SelectTrigger className="mt-1">
                      <SelectValue placeholder="Select mood observed" />
                    </SelectTrigger>
                    <SelectContent>
                      {MOOD_OPTIONS.map((m) => (
                        <SelectItem key={m} value={m}>{m}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Additional Comments */}
                <div>
                  <Label className="text-xs text-muted-foreground">Additional Comments</Label>
                  <Textarea
                    placeholder="Any additional observations or comments about the session..."
                    value={selectedTherapies.join('\n')}
                    onChange={(e) => setSelectedTherapies(e.target.value ? [e.target.value] : [])}
                    className="mt-1 min-h-[60px]"
                  />
                </div>

                <div>
                  <Label className="text-xs text-muted-foreground">Caregiver Report (optional)</Label>
                  <Textarea
                    placeholder="Any specific concerns or updates from caregiver..."
                    value={caregiverReport}
                    onChange={(e) => setCaregiverReport(e.target.value)}
                    className="mt-1 min-h-[60px]"
                  />
                </div>
              </CardContent>
            </Card>

            {/* Objective - Activity Selection */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded bg-green-100 text-green-700 flex items-center justify-center text-sm font-bold">O</span>
                    Activities Performed
                  </div>
                  {selectedActivities.length > 0 && (
                    <Badge className="bg-green-600">{selectedActivities.length} selected</Badge>
                  )}
                </CardTitle>
                <CardDescription>Select all activities performed during this session</CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-2">
                  {ACTIVITY_CATEGORIES.map((category) => (
                    <div key={category.name} className="border rounded-lg overflow-hidden">
                      <button
                        type="button"
                        onClick={() => toggleCategory(category.name)}
                        className="w-full px-3 py-2 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-left"
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-sm">{category.name}</span>
                          {(() => {
                            const customExercises = getCustomExercisesForCategory(category.name);
                            const allCategoryActivities = [...category.activities, ...customExercises];
                            const selectedCount = selectedActivities.filter(a => allCategoryActivities.includes(a.name)).length;
                            return selectedCount > 0 && (
                              <Badge className="bg-green-100 text-green-700 text-xs">
                                {selectedCount}
                              </Badge>
                            );
                          })()}
                        </div>
                        {expandedCategories.includes(category.name) ? (
                          <ChevronUp className="w-4 h-4 text-muted-foreground/70" />
                        ) : (
                          <ChevronDown className="w-4 h-4 text-muted-foreground/70" />
                        )}
                      </button>

                      {expandedCategories.includes(category.name) && (
                        <div className="p-3">
                          {/* Built-in activities */}
                          <div className="grid grid-cols-1 md:grid-cols-2 gap-1 max-h-48 overflow-y-auto">
                            {category.activities.map((activity) => (
                              <label
                                key={activity}
                                className={`flex items-center gap-2 p-2 rounded cursor-pointer text-sm transition-colors ${
                                  isActivitySelected(activity)
                                    ? "bg-green-50 text-green-800"
                                    : "hover:bg-slate-50"
                                }`}
                              >
                                <Checkbox
                                  checked={isActivitySelected(activity)}
                                  onCheckedChange={() => toggleActivity(activity)}
                                />
                                <span className="text-xs">{activity}</span>
                              </label>
                            ))}
                            {/* Custom exercises from exercise bank */}
                            {getCustomExercisesForCategory(category.name).map((exercise) => (
                              <label
                                key={`custom-${exercise}`}
                                className={`flex items-center gap-2 p-2 rounded cursor-pointer text-sm transition-colors ${
                                  isActivitySelected(exercise)
                                    ? "bg-blue-50 text-blue-800"
                                    : "hover:bg-slate-50"
                                }`}
                              >
                                <Checkbox
                                  checked={isActivitySelected(exercise)}
                                  onCheckedChange={() => toggleActivity(exercise)}
                                />
                                <span className="text-xs">{exercise}</span>
                                <Badge variant="outline" className="text-[10px] px-1 py-0 ml-auto">Custom</Badge>
                              </label>
                            ))}
                          </div>

                          {/* Add new exercise input */}
                          <div className="mt-3 pt-3 border-t">
                            <Label className="text-xs text-muted-foreground mb-1 block">Add Custom Exercise</Label>
                            <div className="flex gap-2">
                              <Input
                                placeholder="Type exercise name..."
                                value={newExerciseInputs[category.name] || ""}
                                onChange={(e) => setNewExerciseInputs(prev => ({
                                  ...prev,
                                  [category.name]: e.target.value
                                }))}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    handleAddNewExercise(category.name);
                                  }
                                }}
                                className="flex-1 h-8 text-xs"
                              />
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                onClick={() => handleAddNewExercise(category.name)}
                                disabled={!(newExerciseInputs[category.name] || "").trim() || addExerciseMutation.isPending}
                                className="h-8"
                              >
                                {addExerciseMutation.isPending ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Plus className="w-3 h-3" />
                                )}
                              </Button>
                            </div>
                            <p className="text-[10px] text-muted-foreground/70 mt-1">
                              Added exercises will be saved and available for future sessions
                            </p>
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {selectedActivities.length > 0 && (
                  <div className="mt-4 space-y-4">
                    {/* Apply to All Section */}
                    <div className="p-3 bg-blue-50 rounded-lg border border-blue-200">
                      <div className="flex items-center justify-between mb-2">
                        <Label className="text-sm font-medium text-blue-800">Apply Same Assessment to All Exercises</Label>
                        <Button
                          size="sm"
                          variant="default"
                          className="h-7 text-xs"
                          onClick={applyAssessmentToAll}
                        >
                          Apply to All
                        </Button>
                      </div>
                      <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                        <div>
                          <Label className="text-[10px] text-blue-600">Performance</Label>
                          <Select value={applyToAllAssessment.performance ?? ""} onValueChange={(v) => setApplyToAllAssessment(prev => ({ ...prev, performance: v }))}>
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue placeholder="Select" />
                            </SelectTrigger>
                            <SelectContent>
                              {ASSESSMENT_OPTIONS.performance.map((o) => (
                                <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-[10px] text-blue-600">Assistance</Label>
                          <Select value={applyToAllAssessment.assistance ?? ""} onValueChange={(v) => setApplyToAllAssessment(prev => ({ ...prev, assistance: v }))}>
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue placeholder="Select" />
                            </SelectTrigger>
                            <SelectContent>
                              {ASSESSMENT_OPTIONS.assistance.map((o) => (
                                <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-[10px] text-blue-600">Strength</Label>
                          <Select value={applyToAllAssessment.strength ?? ""} onValueChange={(v) => setApplyToAllAssessment(prev => ({ ...prev, strength: v }))}>
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue placeholder="Select" />
                            </SelectTrigger>
                            <SelectContent>
                              {ASSESSMENT_OPTIONS.strength.map((o) => (
                                <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-[10px] text-blue-600">Motor Planning</Label>
                          <Select value={applyToAllAssessment.motorPlanning ?? ""} onValueChange={(v) => setApplyToAllAssessment(prev => ({ ...prev, motorPlanning: v }))}>
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue placeholder="Select" />
                            </SelectTrigger>
                            <SelectContent>
                              {ASSESSMENT_OPTIONS.motorPlanning.map((o) => (
                                <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                        <div>
                          <Label className="text-[10px] text-blue-600">Sensory Reg.</Label>
                          <Select value={applyToAllAssessment.sensoryRegulation ?? ""} onValueChange={(v) => setApplyToAllAssessment(prev => ({ ...prev, sensoryRegulation: v }))}>
                            <SelectTrigger className="h-7 text-xs">
                              <SelectValue placeholder="Select" />
                            </SelectTrigger>
                            <SelectContent>
                              {ASSESSMENT_OPTIONS.sensoryRegulation.map((o) => (
                                <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      </div>
                    </div>

                    {/* Individual Exercise Assessments */}
                    <div className="space-y-3">
                      <Label className="text-sm font-medium text-foreground">Individual Exercise Assessments</Label>
                      {selectedActivities.map((activity) => (
                        <div
                          key={activity.name}
                          className="p-3 bg-green-50 rounded-lg border border-green-200"
                        >
                          <div className="flex items-center justify-between mb-2">
                            <span className="text-sm font-medium text-green-800">{activity.name}</span>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-6 px-2 text-red-500 hover:text-red-700 hover:bg-red-50"
                              onClick={() => toggleActivity(activity.name)}
                            >
                              <X className="w-3 h-3 mr-1" />
                              <span className="text-xs">Remove</span>
                            </Button>
                          </div>
                          {/* Narrative-first input (clinician feedback): the story of
                              the activity is the primary objective data; structured
                              ratings below are optional. */}
                          <div className="mb-2">
                            <Label className="text-[10px] text-green-600">
                              What happened / how did the patient respond?
                            </Label>
                            <Textarea
                              value={activity.response ?? ""}
                              onChange={(e) => updateActivityResponse(activity.name, e.target.value)}
                              placeholder="e.g., Started with high arousal and difficulty following directions; after graded vestibular input on the swing, was able to follow a 2-step direction."
                              rows={2}
                              className="text-xs bg-card"
                              data-testid={`textarea-activity-response-${activity.name}`}
                            />
                          </div>
                          {!activity.assessment?.assistance && !isStActivity(activity.name) && (
                            <p className="text-[11px] text-teal-700 mb-1 flex items-center gap-1">
                              <TrendingUp className="w-3 h-3" />
                              Add a Level of Assist below to track this exercise's progress over time.
                            </p>
                          )}
                          <details className="group">
                            <summary className="text-[11px] text-green-700 cursor-pointer select-none hover:underline">
                              Optional structured ratings
                            </summary>
                            <div className="mt-2">
                          {isStActivity(activity.name) ? (
                            <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                              <div>
                                <Label className="text-[10px] text-green-600">Performance</Label>
                                <Select value={activity.assessment.performance ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'performance', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ST_ASSESSMENT_OPTIONS.performance.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Cueing Level</Label>
                                <Select value={activity.assessment.cueingLevel ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'cueingLevel', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ST_ASSESSMENT_OPTIONS.cueingLevel.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Accuracy %</Label>
                                <Select value={activity.assessment.accuracy ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'accuracy', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ST_ASSESSMENT_OPTIONS.accuracy.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Stimulability</Label>
                                <Select value={activity.assessment.stimulability ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'stimulability', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ST_ASSESSMENT_OPTIONS.stimulability.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Carryover</Label>
                                <Select value={activity.assessment.carryover ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'carryover', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ST_ASSESSMENT_OPTIONS.carryover.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                          ) : (
                            <div className="grid grid-cols-2 md:grid-cols-5 gap-2">
                              <div>
                                <Label className="text-[10px] text-green-600">Performance</Label>
                                <Select value={activity.assessment.performance ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'performance', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ASSESSMENT_OPTIONS.performance.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Assistance</Label>
                                <Select value={activity.assessment.assistance ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'assistance', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ASSESSMENT_OPTIONS.assistance.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Strength</Label>
                                <Select value={activity.assessment.strength ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'strength', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ASSESSMENT_OPTIONS.strength.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Motor Planning</Label>
                                <Select value={activity.assessment.motorPlanning ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'motorPlanning', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ASSESSMENT_OPTIONS.motorPlanning.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                              <div>
                                <Label className="text-[10px] text-green-600">Sensory Reg.</Label>
                                <Select value={activity.assessment.sensoryRegulation ?? ""} onValueChange={(v) => updateActivityAssessment(activity.name, 'sensoryRegulation', v)}>
                                  <SelectTrigger className="h-7 text-xs bg-card">
                                    <SelectValue placeholder="Select" />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ASSESSMENT_OPTIONS.sensoryRegulation.map((o) => (
                                      <SelectItem key={o} value={o} className="text-xs">{o}</SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </div>
                            </div>
                          )}
                            </div>
                          </details>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Interventions Library — HIDDEN April 2026.
             *
             * The library duplicated activity-level items that now live
             * exclusively in (O) Activities Performed. We're keeping the
             * JSX, the API endpoint, the schema table, and the seed in
             * place so this card can be re-enabled later (e.g. for
             * higher-level templates: caregiver education, HEP, AAC
             * setup) by flipping SHOW_INTERVENTIONS_CARD back to true.
             * Don't delete this block — it's the cheapest way to bring
             * the feature back if/when needed.
             */}
            {SHOW_INTERVENTIONS_CARD && (
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded bg-emerald-100 text-emerald-700 flex items-center justify-center text-sm font-bold">+</span>
                    Interventions
                  </div>
                  {selectedInterventions.length > 0 && (
                    <Badge className="bg-emerald-600">{selectedInterventions.length} selected</Badge>
                  )}
                </CardTitle>
                <CardDescription>
                  Higher-level intervention library. Practice admins can add custom items in Settings.
                </CardDescription>
              </CardHeader>
              <CardContent>
                {interventionTemplates?.categories?.length ? (
                  <div className="space-y-2">
                    {interventionTemplates.categories.map((cat) => {
                      const expanded = expandedInterventionCategories.includes(cat.category);
                      const selectedCount = cat.items.filter((i) => selectedInterventions.includes(i.name)).length;
                      return (
                        <div key={cat.category} className="border rounded-lg overflow-hidden">
                          <button
                            type="button"
                            onClick={() => toggleInterventionCategory(cat.category)}
                            className="w-full px-3 py-2 bg-slate-50 hover:bg-slate-100 flex items-center justify-between text-left"
                          >
                            <div className="flex items-center gap-2">
                              <span className="font-medium text-sm">{cat.category}</span>
                              {selectedCount > 0 && (
                                <Badge className="bg-emerald-100 text-emerald-700 text-xs">
                                  {selectedCount}
                                </Badge>
                              )}
                            </div>
                            {expanded ? (
                              <ChevronUp className="w-4 h-4 text-muted-foreground/70" />
                            ) : (
                              <ChevronDown className="w-4 h-4 text-muted-foreground/70" />
                            )}
                          </button>
                          {expanded && (
                            <div className="p-3 grid grid-cols-1 md:grid-cols-2 gap-1">
                              {cat.items.map((item) => {
                                const checked = selectedInterventions.includes(item.name);
                                return (
                                  <label
                                    key={item.id}
                                    className={`flex items-center gap-2 p-2 rounded cursor-pointer text-sm transition-colors ${
                                      checked ? "bg-emerald-50 text-emerald-800" : "hover:bg-slate-50"
                                    }`}
                                  >
                                    <Checkbox
                                      checked={checked}
                                      onCheckedChange={() => toggleIntervention(item.name)}
                                    />
                                    <span className="text-xs flex-1">{item.name}</span>
                                    {item.isCustom && (
                                      <Badge variant="outline" className="text-[10px] px-1 py-0">Custom</Badge>
                                    )}
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">Loading intervention library…</p>
                )}
              </CardContent>
            </Card>
            )}

            {/* Assessment Quick Selections — demoted to optional (clinician
                feedback): the AI drafts the Assessment from the per-activity
                narratives, goals, and prior sessions; these global ratings are
                a duplicate of the per-activity ones and stay collapsed. */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <span className="w-6 h-6 rounded bg-purple-100 text-purple-700 flex items-center justify-center text-sm font-bold">A</span>
                  Assessment
                </CardTitle>
                <CardDescription className="text-xs">
                  The AI drafts this section from your activity narratives, the patient's goals, and prior sessions — you review and edit it after generation.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <details>
                  <summary className="text-xs text-purple-700 cursor-pointer select-none hover:underline mb-2">
                    Optional overall ratings
                  </summary>
                {/* Shown values are the per-exercise ratings when every rated
                    exercise agrees (derived on every render, never written into
                    the global state); choosing a value here overrides them. */}
                {(() => {
                  const effective = mergeGlobalAssessment(assessment, selectedActivities);
                  const derived = (["performance", "assistance", "strength", "motorPlanning", "sensoryRegulation"] as const)
                    .filter((f) => !assessment[f] && effective[f]);
                  return derived.length > 0 ? (
                    <p className="text-[10px] text-muted-foreground mb-1" data-testid="overall-ratings-derived-hint">
                      Filled from the per-exercise ratings; choose a value here to override.
                    </p>
                  ) : null;
                })()}
                <div className="grid grid-cols-2 md:grid-cols-3 gap-3 mt-2">
                  <div>
                    <Label className="text-xs text-muted-foreground">Performance</Label>
                    <Select value={mergeGlobalAssessment(assessment, selectedActivities).performance} onValueChange={(v) => setAssessment({...assessment, performance: v})}>
                      <SelectTrigger className="mt-1 text-xs">
                        <SelectValue placeholder="Select" />
                      </SelectTrigger>
                      <SelectContent>
                        {ASSESSMENT_OPTIONS.performance.map((o) => (
                          <SelectItem key={o} value={o}>{o}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Assistance</Label>
                    <Select value={mergeGlobalAssessment(assessment, selectedActivities).assistance} onValueChange={(v) => setAssessment({...assessment, assistance: v})}>
                      <SelectTrigger className="mt-1 text-xs">
                        <SelectValue placeholder="Select" />
                      </SelectTrigger>
                      <SelectContent>
                        {ASSESSMENT_OPTIONS.assistance.map((o) => (
                          <SelectItem key={o} value={o}>{o}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Strength</Label>
                    <Select value={mergeGlobalAssessment(assessment, selectedActivities).strength} onValueChange={(v) => setAssessment({...assessment, strength: v})}>
                      <SelectTrigger className="mt-1 text-xs">
                        <SelectValue placeholder="Select" />
                      </SelectTrigger>
                      <SelectContent>
                        {ASSESSMENT_OPTIONS.strength.map((o) => (
                          <SelectItem key={o} value={o}>{o}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div>
                    <Label className="text-xs text-muted-foreground">Motor Planning</Label>
                    <Select value={mergeGlobalAssessment(assessment, selectedActivities).motorPlanning} onValueChange={(v) => setAssessment({...assessment, motorPlanning: v})}>
                      <SelectTrigger className="mt-1 text-xs">
                        <SelectValue placeholder="Select" />
                      </SelectTrigger>
                      <SelectContent>
                        {ASSESSMENT_OPTIONS.motorPlanning.map((o) => (
                          <SelectItem key={o} value={o}>{o}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="md:col-span-2">
                    <Label className="text-xs text-muted-foreground">Sensory Regulation</Label>
                    <Select value={mergeGlobalAssessment(assessment, selectedActivities).sensoryRegulation} onValueChange={(v) => setAssessment({...assessment, sensoryRegulation: v})}>
                      <SelectTrigger className="mt-1 text-xs">
                        <SelectValue placeholder="Select" />
                      </SelectTrigger>
                      <SelectContent>
                        {ASSESSMENT_OPTIONS.sensoryRegulation.map((o) => (
                          <SelectItem key={o} value={o}>{o}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                </details>
              </CardContent>
            </Card>

            {/* Plan */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <span className="w-6 h-6 rounded bg-orange-100 text-orange-700 flex items-center justify-center text-sm font-bold">P</span>
                  Plan
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div>
                  <Label className="text-xs text-muted-foreground">Plan Next Steps</Label>
                  <Select value={planNextSteps} onValueChange={setPlanNextSteps}>
                    <SelectTrigger className="mt-1">
                      <SelectValue placeholder="Select next steps" />
                    </SelectTrigger>
                    <SelectContent>
                      {PLAN_OPTIONS.map((o) => (
                        <SelectItem key={o} value={o}>{o}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div>
                  <Label className="text-xs text-muted-foreground">Next Session Focus <span className="text-red-500">*</span></Label>
                  <Textarea
                    placeholder="Areas to target next session..."
                    value={nextSessionFocus}
                    onChange={(e) => setNextSessionFocus(e.target.value)}
                    className="mt-1 min-h-[50px]"
                    required
                  />
                </div>
                <div>
                  <Label className="text-xs text-muted-foreground">Home Program (optional)</Label>
                  <Textarea
                    placeholder="Recommendations for caregiver/home activities..."
                    value={homeProgram}
                    onChange={(e) => setHomeProgram(e.target.value)}
                    className="mt-1 min-h-[50px]"
                  />
                </div>
              </CardContent>
            </Card>

            {/* Goal Progress Section */}
            {activePlanData && activePlanData.goals && activePlanData.goals.length > 0 && (
              <Card className="border-indigo-200">
                <CardHeader className="pb-3">
                  <CardTitle className="text-base flex items-center gap-2">
                    <span className="w-6 h-6 rounded bg-indigo-100 text-indigo-700 flex items-center justify-center text-sm font-bold">G</span>
                    Goal Progress
                  </CardTitle>
                  <CardDescription className="text-xs">
                    Track progress on treatment goals for this session
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  {activePlanData.goals.map((goal) => {
                    const existingEntry = goalProgressEntries.find(e => e.goalId === goal.id);
                    const isTracked = !!existingEntry;

                    return (
                      <div
                        key={goal.id}
                        className={`border rounded-lg p-3 transition-colors ${
                          isTracked ? "border-indigo-300 bg-indigo-50 dark:bg-indigo-950/20" : "border-slate-200"
                        }`}
                      >
                        <div className="flex items-start justify-between mb-2">
                          <div className="flex-1">
                            <div className="flex items-center gap-2 mb-1">
                              <span className="text-xs font-bold text-muted-foreground/70">GOAL {goal.goalNumber}</span>
                              <Badge variant="outline" className="text-xs">
                                {goal.status ? goal.status.replace(/_/g, " ") : "not started"}
                              </Badge>
                            </div>
                            <p className="text-sm text-foreground dark:text-muted-foreground">{goal.description}</p>
                          </div>
                          <Button
                            variant={isTracked ? "default" : "outline"}
                            size="sm"
                            className="ml-2 shrink-0"
                            onClick={() => {
                              if (isTracked) {
                                setGoalProgressEntries(prev => prev.filter(e => e.goalId !== goal.id));
                              } else {
                                setGoalProgressEntries(prev => [
                                  ...prev,
                                  {
                                    goalId: goal.id,
                                    goalDescription: goal.description,
                                    progressNote: "",
                                    progressPercentage: goal.progressPercentage || 0,
                                  },
                                ]);
                              }
                            }}
                          >
                            {isTracked ? (
                              <><CheckCircle className="w-3 h-3 mr-1" /> Tracking</>
                            ) : (
                              <><Plus className="w-3 h-3 mr-1" /> Track</>
                            )}
                          </Button>
                        </div>

                        {isTracked && existingEntry && (
                          <div className="mt-2 space-y-2 pt-2 border-t border-indigo-200">
                            <div>
                              <Label className="text-xs text-muted-foreground">Progress Note</Label>
                              <Textarea
                                placeholder="Describe progress observed this session..."
                                value={existingEntry.progressNote}
                                onChange={(e) => {
                                  setGoalProgressEntries(prev =>
                                    prev.map(entry =>
                                      entry.goalId === goal.id
                                        ? { ...entry, progressNote: e.target.value }
                                        : entry
                                    )
                                  );
                                }}
                                className="mt-1 min-h-[40px] text-sm"
                              />
                            </div>
                            <div>
                              <Label className="text-xs text-muted-foreground">
                                Progress: {existingEntry.progressPercentage}%
                              </Label>
                              <input
                                type="range"
                                min="0"
                                max="100"
                                step="5"
                                value={existingEntry.progressPercentage}
                                onChange={(e) => {
                                  setGoalProgressEntries(prev =>
                                    prev.map(entry =>
                                      entry.goalId === goal.id
                                        ? { ...entry, progressPercentage: parseInt(e.target.value) }
                                        : entry
                                    )
                                  );
                                }}
                                className="w-full mt-1 h-2 bg-slate-200 rounded-lg appearance-none cursor-pointer accent-indigo-600"
                              />
                              <div className="flex justify-between text-xs text-muted-foreground/70 mt-0.5">
                                <span>0%</span>
                                <span>50%</span>
                                <span>100%</span>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </CardContent>
              </Card>
            )}

            {showDemoQaTools && (
              <label
                className="flex items-start gap-2 rounded-md border border-dashed border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900"
                data-testid="demo-force-fallback"
              >
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={forceFallback}
                  onChange={(e) => setForceFallback(e.target.checked)}
                />
                <span>
                  <span className="font-medium">Demo test fixture:</span> generate with the rule-based
                  fallback instead of the AI. This is what every practice gets if the AI is unavailable.
                  Only shown in the demo practice, to platform operators or with ?qa=1.
                </span>
              </label>
            )}

            {/* Generate Button */}
            <Button
              onClick={generateNoteAndCodes}
              disabled={isGenerating || missingRequiredFields.length > 0}
              aria-describedby={missingRequiredFields.length > 0 ? "generate-missing-fields" : undefined}
              className="w-full h-12 text-base bg-gradient-to-r from-purple-600 to-blue-600 hover:from-purple-700 hover:to-blue-700"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                  Generating Note & Codes...
                </>
              ) : (
                <>
                  <Sparkles className="w-5 h-5 mr-2" />
                  Generate SOAP Note & Billing Codes
                </>
              )}
            </Button>

            {missingRequiredFields.length > 0 && (
              <p
                id="generate-missing-fields"
                role="status"
                className="text-xs text-amber-700 text-center -mt-2"
                data-testid="generate-missing-fields"
              >
                To generate, still needed: {missingRequiredFields.join(", ")}
              </p>
            )}

            {/* Live preview: the note materializes here while Claude writes it. */}
            {isGenerating && streamPreview && (
              <Card className="border-purple-200 bg-purple-50/50">
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm flex items-center gap-2 text-purple-700">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Writing your note…
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <pre className="whitespace-pre-wrap break-words text-xs text-gray-700 font-sans max-h-72 overflow-y-auto">
                    {streamPreview}
                  </pre>
                </CardContent>
              </Card>
            )}
          </div>

          {/* Right Column - Generated Output */}
          <div className="space-y-4" id="generated-note-section">
            {generatedNote ? (
              <>
                <DraftSavedIndicator
                  saving={draftSaving}
                  lastSavedAt={draftLastSavedAt}
                  error={draftError}
                />
                {generatedNote.generationMode === "fallback" && (
                  <Alert className="border-amber-300 bg-amber-50">
                    <AlertTriangle className="h-4 w-4 text-amber-600" />
                    <AlertDescription className="text-amber-800 text-sm">
                      <strong>Rule-based draft — AI was unavailable.</strong> This note was
                      generated from a template, not from the AI reading this session's
                      documentation, so it may contain generic content. Review every section
                      carefully and edit as needed before signing or billing.
                    </AlertDescription>
                  </Alert>
                )}
                {/* CPT Codes Card */}
                <Card className="border-green-200 bg-green-50">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base flex items-center gap-2">
                      <Brain className="w-5 h-5 text-green-600" />
                      Suggested Billing Codes
                    </CardTitle>
                    <CardDescription className="text-xs">
                      AI-suggested codes based on the documented care — the treating provider reviews and approves all coding decisions.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-2">
                    {(generatedNote.cptCodes || []).map((code, index) => (
                      <div key={code.code} className={`p-3 rounded-lg border ${index === 0 ? 'bg-green-100 border-green-300' : 'bg-card'}`}>
                        <div className="flex items-center justify-between mb-1">
                          <div className="flex items-center gap-2">
                            <Badge className={`font-mono ${index === 0 ? 'bg-green-600' : ''}`}>{code.code}</Badge>
                            <span className="text-xs text-muted-foreground">{formatUnits(code.units)}</span>
                          </div>
                          {isAdmin && (
                            <span className={`text-sm font-semibold ${index === 0 ? 'text-green-700' : 'text-green-600'}`}>
                              ${code.reimbursement.toFixed(2)}
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-medium">{code.name}</p>
                        <p className="text-xs text-muted-foreground mt-1">{code.rationale}</p>
                      </div>
                    ))}

                    <Separator className="my-2" />

                    {isAdmin && (
                      <div className="flex items-center justify-between font-semibold">
                        <span>Session Total</span>
                        <span className="text-green-700 text-lg">${totalReimbursement.toFixed(2)}</span>
                      </div>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {describeBilledUnits((generatedNote.cptCodes || []).reduce((sum, c) => sum + c.units, 0), duration)}
                    </p>

                    {/* AI Billing Rationale */}
                    {generatedNote.billingRationale && (
                      <>
                        <Separator className="my-2" />
                        <div className="p-2 bg-blue-50 rounded-lg">
                          <div className="flex items-center gap-1 mb-1">
                            <Lightbulb className="w-3 h-3 text-blue-600" />
                            <span className="text-xs font-medium text-blue-700">AI Coding Rationale</span>
                          </div>
                          <p className="text-xs text-muted-foreground">{generatedNote.billingRationale}</p>
                        </div>
                      </>
                    )}

                    {/* Audit Notes */}
                    {generatedNote.auditNotes && generatedNote.auditNotes.length > 0 && (
                      <div className="p-2 bg-amber-50 rounded-lg">
                        <div className="flex items-center gap-1 mb-1">
                          <CheckCircle className="w-3 h-3 text-amber-600" />
                          <span className="text-xs font-medium text-amber-700">Audit Support</span>
                        </div>
                        <ul className="text-xs text-muted-foreground space-y-1">
                          {generatedNote.auditNotes.map((note, i) => (
                            <li key={i}>• {note}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </CardContent>
                </Card>

                {/* TimeBlocks - Per-15-minute billing for insurers that require it */}
                {generatedNote.timeBlocks && generatedNote.timeBlocks.length > 0 && (
                  <Card className="border-purple-200">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-base flex items-center gap-2">
                        <Clock className="w-5 h-5 text-purple-600" />
                        Billing by Time Block
                      </CardTitle>
                      <CardDescription className="text-xs">
                        For insurers requiring separate codes per 15-minute unit
                      </CardDescription>
                    </CardHeader>
                    <CardContent>
                      <div className="space-y-2">
                        {generatedNote.timeBlocks.map((block) => (
                          <div
                            key={block.blockNumber}
                            className="flex items-center gap-3 p-2 bg-slate-50 rounded-lg border"
                          >
                            <div className="w-16 text-center">
                              <span className="text-xs font-mono text-muted-foreground">
                                {block.startMinute}-{block.endMinute} min
                              </span>
                            </div>
                            <Select
                              value={block.code}
                              onValueChange={(newCode) => {
                                // Update the timeblock code
                                const updatedBlocks = generatedNote.timeBlocks!.map(b =>
                                  b.blockNumber === block.blockNumber
                                    ? { ...b, code: newCode, codeName: CPT_CODE_INFO[newCode as keyof typeof CPT_CODE_INFO]?.name || newCode }
                                    : b
                                );
                                setGeneratedNote({
                                  ...generatedNote,
                                  timeBlocks: updatedBlocks,
                                  totalReimbursement: sumTimeBlockRates(updatedBlocks)
                                });
                              }}
                            >
                              <SelectTrigger className="w-28 h-8 text-xs">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {Object.entries(CPT_CODE_INFO).map(([code, info]) => (
                                  <SelectItem key={code} value={code}>
                                    {code}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <span className="text-xs text-muted-foreground flex-1">{block.codeName}</span>
                            {isAdmin && (
                              <span className="text-xs font-semibold text-green-600">${block.rate.toFixed(2)}</span>
                            )}
                          </div>
                        ))}
                      </div>
                      {isAdmin && (
                        <>
                          <Separator className="my-3" />
                          <div className="flex items-center justify-between text-sm">
                            {/* Each block above already shows its own correct
                                rate (per-code practice rate where configured,
                                set alongside the fix for the "Suggested
                                Billing Codes" total). This summary used to
                                recompute blocks.length * a single flat rate
                                instead of summing the blocks' own rates --
                                reproducing a flat-rate total here even after
                                the main total elsewhere was fixed to use
                                real per-code rates. sumTimeBlockRates is the
                                one place this is computed now, so both call
                                sites in this view can't drift apart again. */}
                            <span className="text-muted-foreground">
                              {generatedNote.timeBlocks.length} block{generatedNote.timeBlocks.length === 1 ? '' : 's'}
                            </span>
                            <span className="font-bold text-green-700">
                              Total: ${sumTimeBlockRates(generatedNote.timeBlocks).toFixed(2)}
                            </span>
                          </div>
                        </>
                      )}
                    </CardContent>
                  </Card>
                )}

                {/* Generated SOAP Note */}
                <Card>
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between">
                      <CardTitle className="text-base flex items-center gap-2">
                        <FileText className="w-5 h-5 text-blue-600" />
                        Generated SOAP Note
                      </CardTitle>
                      <TextToSpeech
                        text={`Subjective: ${generatedNote.subjective}\n\nObjective: ${generatedNote.objective}\n\nAssessment: ${generatedNote.assessment}\n\nPlan: ${generatedNote.plan}`}
                        label="Listen"
                        showVoiceSelector
                      />
                    </div>
                  </CardHeader>
                  <CardContent className="space-y-3 text-sm">
                    {/* Every section is therapist-editable in place (QA sweep
                        2026-11-18: these were read-only paragraphs while the
                        doc-check copy below said "edit the sections above").
                        Edits land in generatedNote, so Save / draft / sign
                        store what the therapist approved, not what the model
                        drafted. */}
                    <GeneratedSoapSection
                      sectionKey="subjective"
                      label="SUBJECTIVE"
                      labelClassName="text-blue-600"
                      value={generatedNote.subjective}
                      edited={therapistEditedSections.has("subjective")}
                      onSave={(t) => saveSectionEdit("subjective", t)}
                      disabled={weaving}
                    />
                    <Separator />
                    <GeneratedSoapSection
                      sectionKey="objective"
                      label="OBJECTIVE"
                      labelClassName="text-green-600"
                      value={generatedNote.objective}
                      edited={therapistEditedSections.has("objective")}
                      onSave={(t) => saveSectionEdit("objective", t)}
                      disabled={weaving}
                      footer={
                        /* Per-activity CPT pairing (Megan's ask, Kelli-approved):
                           activity description and billing code live together in
                           the Objective; every code is therapist-editable and
                           edits re-derive the billing codes above. */
                        generatedNote.activityCptPairings && generatedNote.activityCptPairings.length > 0 ? (
                          <ActivityCptPairingEditor
                            pairings={generatedNote.activityCptPairings}
                            catalog={cptCodes?.map((c) => ({ id: c.id, code: c.code, description: c.description }))}
                            onCodeChange={updateActivityPairingCode}
                          />
                        ) : null
                      }
                    />
                    <Separator />
                    <GeneratedSoapSection
                      sectionKey="assessment"
                      label="ASSESSMENT"
                      labelClassName="text-purple-600"
                      value={generatedNote.assessment}
                      edited={therapistEditedSections.has("assessment")}
                      onSave={(t) => saveSectionEdit("assessment", t)}
                      disabled={weaving}
                    />
                    <Separator />
                    <GeneratedSoapSection
                      sectionKey="plan"
                      label="PLAN"
                      labelClassName="text-orange-600"
                      value={generatedNote.plan}
                      edited={therapistEditedSections.has("plan")}
                      onSave={(t) => saveSectionEdit("plan", t)}
                      disabled={weaving}
                    >
                      {planSuggestion ? (
                        <div className="mt-1 space-y-2">
                          <div className="p-2 bg-amber-50 border border-amber-300 rounded-lg" data-testid="plan-suggestion-card">
                            <p className="text-xs font-medium text-amber-800 mb-1">Suggested plan change</p>
                            <p className="text-sm text-amber-900 whitespace-pre-line">{planSuggestion.suggestion}</p>
                            <div className="flex gap-2 mt-2">
                              <Button
                                size="sm"
                                className="h-7 text-xs"
                                onClick={acceptPlanSuggestion}
                                disabled={weaving}
                                data-testid="button-accept-plan-suggestion"
                              >
                                {weaving ? (<><Loader2 className="w-3 h-3 mr-1 animate-spin" />Integrating…</>) : (<><Check className="w-3 h-3 mr-1" />Accept &amp; integrate</>)}
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs"
                                onClick={dismissPlanSuggestion}
                                disabled={weaving}
                                data-testid="button-dismiss-plan-suggestion"
                              >
                                <X className="w-3 h-3 mr-1" />Dismiss
                              </Button>
                            </div>
                          </div>
                          {planSuggestion.remainder && (
                            <p className="text-foreground whitespace-pre-line">{planSuggestion.remainder}</p>
                          )}
                        </div>
                      ) : (
                        <p className="mt-1 text-foreground whitespace-pre-line" data-testid="text-plan">{generatedNote.plan}</p>
                      )}
                    </GeneratedSoapSection>
                    <Separator />
                    {/* Documentation check — review before signing. Never edits
                        the note; asks the therapist for missing facts instead. */}
                    <div data-testid="doc-check-section">
                      <div className="flex items-center justify-between">
                        <Label className="text-xs font-semibold text-teal-700 flex items-center gap-1">
                          <ClipboardCheck className="w-3.5 h-3.5" />
                          DOCUMENTATION CHECK
                        </Label>
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs"
                          onClick={runDocCheck}
                          disabled={docCheckLoading}
                          data-testid="button-run-doc-check"
                        >
                          {docCheckLoading ? (
                            <><Loader2 className="w-3 h-3 mr-1 animate-spin" />Checking…</>
                          ) : docCheck ? 'Re-check' : 'Check documentation'}
                        </Button>
                      </div>
                      {docCheckError && (
                        <p className="text-xs text-red-600 mt-1">{docCheckError}</p>
                      )}
                      {docCheck && (
                        <div className="mt-2 space-y-1">
                          {(() => {
                            const s = docCheckStrength(docCheck.checks);
                            return (
                              <div className="mb-2">
                                <div className="flex items-center justify-between text-xs mb-1">
                                  <span className="text-muted-foreground">Note strength</span>
                                  <span className={`font-medium ${s.text}`}>{s.label}</span>
                                </div>
                                <div className="h-1.5 bg-slate-200 rounded-full overflow-hidden">
                                  <div className={`h-full rounded-full ${s.bar}`} style={{ width: `${s.pct}%` }} />
                                </div>
                              </div>
                            );
                          })()}
                          {docCheck.checks.map((c) => (
                            <div key={c.item} className="flex items-start gap-2 text-xs">
                              {c.status === 'pass' ? (
                                <CheckCircle className="w-3.5 h-3.5 text-green-600 mt-0.5 shrink-0" />
                              ) : (
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
                              )}
                              <span>
                                <span className={c.status === 'pass' ? 'text-foreground' : 'font-medium text-amber-800'}>{c.item}</span>
                                {c.status === 'warn' && <span className="text-muted-foreground"> — {c.detail}</span>}
                              </span>
                            </div>
                          ))}
                          {docCheck.questions.length > 0 && (
                            <div className="mt-2 p-2 bg-amber-50 border border-amber-200 rounded-lg space-y-2">
                              <p className="text-xs font-medium text-amber-800">
                                Answer below and the AI will weave your facts into the note — only what you type, nothing more:
                              </p>
                              {docCheck.questions.map((q) => (
                                <div key={q}>
                                  <p className="text-xs text-amber-800 mb-0.5">{q}</p>
                                  <Textarea
                                    value={docCheckAnswers[q] ?? ''}
                                    onChange={(e) => setDocCheckAnswers((prev) => ({ ...prev, [q]: e.target.value }))}
                                    rows={1}
                                    className="text-xs bg-card"
                                    placeholder="Your answer (or leave blank to skip)"
                                    data-testid={`textarea-doc-check-answer`}
                                  />
                                </div>
                              ))}
                              <div className="flex items-center gap-2">
                                <Button
                                  size="sm"
                                  className="h-7 text-xs"
                                  onClick={handleWeaveAnswers}
                                  disabled={weaving || !docCheck.questions.some((q) => (docCheckAnswers[q] ?? '').trim())}
                                  data-testid="button-weave-answers"
                                >
                                  {weaving ? (<><Loader2 className="w-3 h-3 mr-1 animate-spin" />Weaving…</>) : 'Weave answers into note'}
                                </Button>
                                <span className="text-[10px] text-muted-foreground">
                                  Or use the Edit button on any section above to type the answer in yourself.
                                </span>
                              </div>
                            </div>
                          )}
                          {weaveChanges && weaveChanges.length > 0 && (
                            <div className="mt-2 p-2 bg-teal-50 border border-teal-200 rounded-lg">
                              <div className="flex items-center justify-between mb-1">
                                <p className="text-xs font-medium text-teal-800">What the AI changed:</p>
                                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={undoWeave} data-testid="button-undo-weave">
                                  Undo
                                </Button>
                              </div>
                              <ul className="list-disc pl-4 space-y-0.5">
                                {weaveChanges.map((c, i) => (
                                  <li key={i} className="text-xs text-teal-800">
                                    <span className="uppercase font-medium">{c.section}</span>: {c.summary}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {docCheck.questions.length === 0 && docCheck.checks.every(c => c.status === 'pass') && (
                            <p className="text-xs text-green-700 mt-1">
                              All documentation elements present — ready to sign.
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                    <Separator />
                    <div>
                      <Label className="text-xs font-semibold text-muted-foreground">SIGNATURES</Label>
                      <div className="mt-3 p-4 border rounded-lg bg-slate-50">
                        <div className="flex items-start gap-6">
                          {/* Signature Image or Placeholder */}
                          <div className="flex-1">
                            <p className="text-xs text-muted-foreground mb-2">Therapist Signature</p>
                            {therapistSignature?.signature ? (
                              <div className="border-b-2 border-slate-300 pb-2 mb-2">
                                <img
                                  src={therapistSignature.signature}
                                  alt="Therapist Signature"
                                  className="h-16 max-w-[200px] object-contain"
                                />
                              </div>
                            ) : (
                              // Empty signature line: the printed name sits right below it,
                              // so repeating it here showed the name twice.
                              <div className="border-b-2 border-slate-300 pb-2 mb-2 h-16" aria-label="Signature line" />
                            )}
                            <p className="text-sm font-medium text-foreground">
                              {therapistSignature?.name || `${user?.firstName} ${user?.lastName}`}
                              {(therapistSignature?.credentials || (user as any)?.credentials) && (
                                <span className="text-muted-foreground font-normal">
                                  , {therapistSignature?.credentials || (user as any)?.credentials}
                                </span>
                              )}
                            </p>
                          </div>

                          {/* Date */}
                          <div className="text-right">
                            <p className="text-xs text-muted-foreground mb-2">Date</p>
                            <p className="text-lg font-medium text-foreground">
                              {new Date().toLocaleDateString()}
                            </p>
                          </div>
                        </div>

                        {!therapistSignature?.signature && (
                          <p className="text-xs text-orange-600 mt-3 flex items-center gap-1">
                            <span className="inline-block w-2 h-2 bg-orange-500 rounded-full"></span>
                            No signature on file. Upload your signature in Settings → Therapists.
                          </p>
                        )}
                      </div>
                    </div>
                  </CardContent>
                </Card>

                {/* Save Button — runs the documentation check first; popup is
                    advisory and "Save anyway" is always available. */}
                <Button
                  onClick={handleSaveWithDocCheck}
                  disabled={createSoapNoteMutation.isPending || docCheckLoading || savedNoteInfo !== null}
                  className="w-full h-12 text-base"
                  data-testid="button-save-note"
                >
                  {docCheckLoading ? (
                    <>
                      <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                      Checking documentation...
                    </>
                  ) : createSoapNoteMutation.isPending ? (
                    <>
                      <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                      Saving...
                    </>
                  ) : savedNoteInfo ? (
                    <>
                      {savedSaveMessages?.goalLinkWarning ? (
                        <AlertTriangle className="w-5 h-5 mr-2" />
                      ) : (
                        <CheckCircle className="w-5 h-5 mr-2" />
                      )}
                      {savedSaveMessages?.buttonLabel}
                    </>
                  ) : (
                    <>
                      <CheckCircle className="w-5 h-5 mr-2" />
                      Save Note & Create Claim
                    </>
                  )}
                </Button>

                {/* A save request that did not come back "saved". Pressing Save
                    again repeats the SAME operation, so it cannot create a
                    second note. Saving a separate note is offered only after
                    a definite answer that the original differs or is gone. */}
                {saveIssue && saveIssueMessages && !savedNoteInfo && (
                  <div
                    className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
                    role="alert"
                    data-testid="save-issue"
                    data-save-issue={saveIssue.kind}
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
                      <div>
                        <div className="font-semibold">{saveIssueMessages.title}</div>
                        <div className="mt-0.5">{saveIssueMessages.message}</div>
                        {refusedSaveEntry && (
                          <div
                            className="mt-2"
                            data-testid="save-issue-refused"
                            data-ids-differ={refusedSaveIdsDiffer ? "true" : "false"}
                          >
                            <div>
                              {SOAP_SAVE_REFUSED_MESSAGE}
                              {refusedSaveIdsDiffer ? ` ${SOAP_SAVE_REFUSED_IDS_DIFFER_NOTE}` : ""}
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              className="mt-2"
                              onClick={discardRefusedSave}
                              disabled={createSoapNoteMutation.isPending}
                              data-testid="button-discard-save-request"
                            >
                              {SOAP_SAVE_DISCARD_ACTION}
                            </Button>
                          </div>
                        )}
                        {saveIssueMessages.offerSeparateSave && (
                          <Button
                            size="sm"
                            variant="outline"
                            className="mt-2"
                            onClick={saveAsSeparateNote}
                            disabled={createSoapNoteMutation.isPending}
                            data-testid="button-save-separate-note"
                          >
                            Save as a separate new note
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {/* The save button sits far below the banner at the top of
                    the page, so the same warning is repeated here. */}
                {savedSaveMessages?.goalLinkWarning && (
                  <div
                    className="rounded-lg border border-amber-300 bg-amber-50 p-3 flex items-start gap-2 text-sm text-amber-900"
                    role="alert"
                    data-testid="goal-link-warning-inline"
                  >
                    <AlertTriangle className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
                    <span>{savedSaveMessages.goalLinkWarning}</span>
                  </div>
                )}

                {/* Save-time documentation check popup (advisory) */}
                <Dialog open={docCheckDialogOpen} onOpenChange={setDocCheckDialogOpen}>
                  <DialogContent className="max-w-lg" data-testid="doc-check-dialog">
                    <DialogHeader>
                      <DialogTitle className="flex items-center gap-2">
                        <ClipboardCheck className="w-4 h-4 text-teal-600" />
                        Documentation check
                      </DialogTitle>
                      <DialogDescription>
                        A few elements could be stronger. You can save as-is — this never blocks you.
                      </DialogDescription>
                    </DialogHeader>
                    {docCheck && (
                      <div className="space-y-3">
                        {(() => {
                          const s = docCheckStrength(docCheck.checks);
                          return (
                            <div>
                              <div className="flex items-center justify-between text-xs mb-1">
                                <span className="text-muted-foreground">Note strength</span>
                                <span className={`font-medium ${s.text}`}>{s.label}</span>
                              </div>
                              <div className="h-2 bg-slate-200 rounded-full overflow-hidden">
                                <div className={`h-full rounded-full ${s.bar}`} style={{ width: `${s.pct}%` }} />
                              </div>
                            </div>
                          );
                        })()}
                        <div className="space-y-1">
                          {docCheck.checks.map((c) => (
                            <div key={c.item} className="flex items-start gap-2 text-xs">
                              {c.status === 'pass' ? (
                                <CheckCircle className="w-3.5 h-3.5 text-green-600 mt-0.5 shrink-0" />
                              ) : (
                                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 mt-0.5 shrink-0" />
                              )}
                              <span>
                                <span className={c.status === 'pass' ? '' : 'font-medium text-amber-800'}>{c.item}</span>
                                {c.status === 'warn' && <span className="text-muted-foreground"> — {c.detail}</span>}
                              </span>
                            </div>
                          ))}
                        </div>
                        {docCheck.questions.length > 0 && (
                          <div className="p-2 bg-amber-50 border border-amber-200 rounded-lg">
                            <p className="text-xs font-medium text-amber-800 mb-1">Quick questions that would strengthen it:</p>
                            <ul className="list-disc pl-4 space-y-0.5">
                              {docCheck.questions.map((q, i) => (
                                <li key={i} className="text-xs text-amber-800">{q}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}
                    <DialogFooter className="gap-2">
                      <Button variant="outline" onClick={() => setDocCheckDialogOpen(false)} data-testid="button-review-first">
                        Review & edit first
                      </Button>
                      <Button
                        onClick={() => { setDocCheckDialogOpen(false); startSave(); }}
                        data-testid="button-save-anyway"
                      >
                        Save anyway
                      </Button>
                    </DialogFooter>
                  </DialogContent>
                </Dialog>
              </>
            ) : (
              <Card className="border-dashed">
                <CardContent className="py-12 text-center">
                  <Brain className="w-12 h-12 mx-auto text-muted-foreground mb-4" />
                  <h3 className="font-medium text-muted-foreground mb-2">AI-Generated Output</h3>
                  <p className="text-sm text-muted-foreground/70">
                    Select activities and click generate to create your SOAP note and billing codes
                  </p>
                </CardContent>
              </Card>
            )}

            {/* Recent Notes */}
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <Clock className="w-4 h-4" />
                  Recent Notes
                </CardTitle>
              </CardHeader>
              <CardContent>
                {existingSoapNotes && existingSoapNotes.length > 0 ? (
                  <div className="space-y-2">
                    {existingSoapNotes.slice(0, 3).map((note) => (
                      <div key={note.id} className="p-2 bg-slate-50 rounded text-xs">
                        <div className="flex justify-between">
                          <span className="font-medium">Session #{note.sessionId}</span>
                          <span className="text-muted-foreground/70">
                            {note.createdAt ? new Date(note.createdAt).toLocaleDateString() : ''}
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground/70">No recent notes</p>
                )}
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
