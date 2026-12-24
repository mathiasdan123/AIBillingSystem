import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { apiRequest } from "@/lib/queryClient";
import { useLocation } from "wouter";
import { ChevronLeft, CalendarClock, ChevronRight, Plus, Clock, User, Mail, XCircle, CalendarX, ClipboardList, Repeat, Building2, Check, ChevronsUpDown, ShieldCheck, Loader2, LogIn, LogOut, CalendarCheck, DollarSign, FileText } from "lucide-react";
import type { Appointment } from "@shared/schema";
import AppointmentRequestQueue from "@/components/AppointmentRequestQueue";
import { blockHeightPx, weekNameLines } from "@/lib/calendarBlock";
import CopayModal from "@/components/CopayModal";

interface AvailabilitySlot {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HOURS = Array.from({ length: 12 }, (_, i) => i + 8);

// YYYY-MM-DD of `d` in the BROWSER's timezone, for <input type="date">.
// `toISOString().split("T")[0]` is the UTC calendar day, which after 7 PM
// Eastern is already tomorrow — the dialog then defaulted to the wrong date.
const toLocalDateInput = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// Blank new-appointment form. Pulled out so the initial state and the
// post-save reset cannot drift apart.
const emptyNewAppointment = () => ({
  patientId: "",
  therapistId: "",
  date: toLocalDateInput(new Date()),
  startTime: "09:00",
  type: "Individual Therapy",
  // Optional FK to appointmentTypes catalog. Empty string = no catalog row;
  // legacy behavior preserved (type string + 60min default).
  appointmentTypeId: "",
  // Minutes. String to match Select value contract; coerced to number on POST.
  durationMinutes: "45",
  notes: "",
  // Video visit: family gets a join link in reminders; claims bill POS 10 + modifier 95.
  isTelehealth: false,
  locationId: "",
  recurrencePattern: "none",
  recurrenceEndType: "occurrences",
  numberOfOccurrences: "12",
  recurrenceEndDate: "",
});

const CANCELLATION_REASONS = [
  { value: "patient_request", label: "Patient Request" },
  { value: "sick", label: "Sick" },
  { value: "schedule_conflict", label: "Schedule Conflict" },
  { value: "weather", label: "Weather" },
  { value: "no_show", label: "No Show" },
  { value: "other", label: "Other" },
];

export default function CalendarPage() {
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [currentDate, setCurrentDate] = useState(new Date());
  // Default to day view on mobile (screen width < 768px). Month view is
  // desktop-only-by-default — useful for at-a-glance planning, less useful
  // on a phone.
  const [view, setView] = useState<"week" | "day" | "month">(
    typeof window !== 'undefined' && window.innerWidth < 768 ? "day" : "week"
  );
  const [showNewAppointment, setShowNewAppointment] = useState(false);
  const [showAvailability, setShowAvailability] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [selectedAppointment, setSelectedAppointment] = useState<Appointment | null>(null);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelNotes, setCancelNotes] = useState("");
  const [cancelledBy, setCancelledBy] = useState("");

  const [availability, setAvailability] = useState<AvailabilitySlot[]>([
    { dayOfWeek: 1, startTime: "09:00", endTime: "17:00" },
    { dayOfWeek: 2, startTime: "09:00", endTime: "17:00" },
    { dayOfWeek: 3, startTime: "09:00", endTime: "17:00" },
    { dayOfWeek: 4, startTime: "09:00", endTime: "17:00" },
    { dayOfWeek: 5, startTime: "09:00", endTime: "17:00" },
  ]);

  const [newAppointment, setNewAppointment] = useState(emptyNewAppointment());
  const [isNewPatient, setIsNewPatient] = useState(false);
  const [newPatientData, setNewPatientData] = useState({ firstName: "", lastName: "", phone: "", email: "", insuranceProvider: "", insuranceId: "", policyNumber: "", groupNumber: "", effectiveDate: "" });
  const [patientSearchOpen, setPatientSearchOpen] = useState(false);
  const [patientSearch, setPatientSearch] = useState("");
  const [showSeriesActionDialog, setShowSeriesActionDialog] = useState(false);
  // Reschedule: move one appointment to a new date/time, keeping its length.
  const [showRescheduleDialog, setShowRescheduleDialog] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState("");
  const [rescheduleTime, setRescheduleTime] = useState("");
  const [rescheduleOverlap, setRescheduleOverlap] = useState(false);
  // Appointment-actions dialog opened when the user clicks an appointment cell.
  // Wraps the existing per-cell buttons (Check In, Check Out, Cancel) in one
  // discoverable place — solves the original reviewer complaint that the small
  // in-cell Check In button was easy to miss.
  const [showApptActionsDialog, setShowApptActionsDialog] = useState(false);
  // P0.4 self-pay: short-lived state for the most recently generated payment link
  // so we can show it inline in the actions dialog (copy-to-clipboard + URL).
  const [selfPayLink, setSelfPayLink] = useState<{ appointmentId: number; url: string; amount: string } | null>(null);
  const selfPayMutation = useMutation({
    mutationFn: async (appointmentId: number) => {
      const res = await apiRequest('POST', `/api/appointments/${appointmentId}/self-pay-invoice`, {});
      return res.json();
    },
    onSuccess: (data, appointmentId) => {
      if (data?.success && data?.invoice?.paymentLinkUrl) {
        setSelfPayLink({
          appointmentId,
          url: data.invoice.paymentLinkUrl,
          amount: data.invoice.amount,
        });
        toast({ title: 'Self-pay invoice created', description: `$${data.invoice.amount} link ready to share` });
      } else {
        toast({ title: 'Invoice created', description: data?.error || 'Done.' });
      }
    },
    onError: (err: any) => {
      toast({
        title: 'Could not create self-pay invoice',
        description: err?.message || 'Unknown error',
        variant: 'destructive',
      });
    },
  });
  const [seriesAction, setSeriesAction] = useState<"cancel" | "delete" | null>(null);
  const [seriesActionAppointment, setSeriesActionAppointment] = useState<Appointment | null>(null);

  // Fetch patients: name lookups for every appointment plus the picker.
  // `archived=include` (mirrors #474 on Claims): this list resolves the
  // patient NAME on existing records, and those belong to the patient after
  // the patient is archived. The default list excludes archived patients,
  // which made their existing records read "Patient #n" (QA 2026-11-18).
  // Pickers that create something new use `pickablePatients` instead.
  // The key keeps "/api/patients" first so the existing invalidations
  // (new-patient creation here and in WalkInDialog) still hit it.
  const { data: patients = [] } = useQuery<any[]>({
    queryKey: ["/api/patients", "?archived=include"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/patients?archived=include");
      return res.json();
    },
  });
  const pickablePatients = patients.filter((p: any) => !p.archivedAt);

  // Fetch therapists for the dropdown
  // Use /api/therapists (available to all authenticated users) rather than
  // /api/users (admin-only) so non-admin users can still pick a therapist.
  const { data: therapists = [] } = useQuery<any[]>({
    queryKey: ["/api/therapists"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/therapists");
      return res.json();
    },
  });

  // Therapist to pre-select in the New Appointment dialog when the user has
  // not picked one: the logged-in user if they are a therapist here (a solo
  // practitioner should never have to pick themselves), else the practice's
  // only therapist. Empty when there are several to choose from, or none.
  // Derived (not written into state) so it tracks the therapists query
  // resolving after the dialog is already open.
  const defaultTherapistId = (() => {
    if (user?.id && therapists.some((t: any) => String(t.id) === String(user.id))) return String(user.id);
    if (therapists.length === 1) return String(therapists[0].id);
    return "";
  })();
  const selectedTherapistId = newAppointment.therapistId || defaultTherapistId;

  // Fetch locations for the dropdown
  const { data: locations = [] } = useQuery<any[]>({
    queryKey: ["/api/locations"],
    queryFn: async () => {
      const res = await fetch('/api/locations');
      if (!res.ok) return [];
      return res.json();
    },
  });

  // Fetch the practice's configured appointment types for the Session Type
  // dropdown. Falls back to the legacy hardcoded list when none are configured
  // (rendered inline below) so this PR doesn't break practices that never
  // visited the booking-settings page.
  const { data: appointmentTypeOptions = [] } = useQuery<any[]>({
    queryKey: ["/api/booking/appointment-types"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/booking/appointment-types");
      if (!res.ok) return [];
      return res.json();
    },
  });

  // Location filter state
  const [filterLocationId, setFilterLocationId] = useState<string>("all");

  // Compute date range for the current view
  const getWeekDates = (date: Date) => {
    const start = new Date(date);
    start.setDate(start.getDate() - start.getDay());
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      return d;
    });
  };

  const weekDates = getWeekDates(currentDate);

  // Month grid: 6-week (42-cell) array starting from the Sunday on or before
  // the 1st of the current month. Always 42 cells so the grid height is
  // stable across months (no jitter from 4-row Feb vs 6-row long months).
  const getMonthGridDates = (date: Date): Date[] => {
    const firstOfMonth = new Date(date.getFullYear(), date.getMonth(), 1);
    const gridStart = new Date(firstOfMonth);
    gridStart.setDate(firstOfMonth.getDate() - firstOfMonth.getDay()); // back up to Sunday
    return Array.from({ length: 42 }, (_, i) => {
      const d = new Date(gridStart);
      d.setDate(gridStart.getDate() + i);
      return d;
    });
  };
  const monthGridDates = getMonthGridDates(currentDate);

  // Fetch appointments from backend over the visible range. Week view ⇒
  // current week. Day view ⇒ current week (so back-nav stays smooth).
  // Month view ⇒ the full 42-cell grid (includes prior/next-month tails).
  const weekStart = new Date(weekDates[0]);
  weekStart.setHours(0, 0, 0, 0);
  const weekEnd = new Date(weekDates[6]);
  weekEnd.setHours(23, 59, 59, 999);
  const monthGridStart = new Date(monthGridDates[0]);
  monthGridStart.setHours(0, 0, 0, 0);
  const monthGridEnd = new Date(monthGridDates[41]);
  monthGridEnd.setHours(23, 59, 59, 999);
  const queryRangeStart = view === "month" ? monthGridStart : weekStart;
  const queryRangeEnd = view === "month" ? monthGridEnd : weekEnd;

  const { data: appointments = [] } = useQuery<Appointment[]>({
    queryKey: ["/api/appointments", `?start=${queryRangeStart.toISOString()}&end=${queryRangeEnd.toISOString()}`],
  });

  // This week's cancellation summary
  const thisWeekCancelled = appointments.filter(a => a.status === "cancelled").length;
  const thisWeekTotal = appointments.length;
  const thisWeekRate = thisWeekTotal > 0 ? Math.round((thisWeekCancelled / thisWeekTotal) * 100) : 0;

  // Create appointment mutation
  const createMutation = useMutation({
    mutationFn: async (data: any) => {
      const res = await apiRequest("POST", "/api/appointments", data);
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      setShowNewAppointment(false);
      const desc = data.seriesInfo
        ? `Created ${data.seriesInfo.totalCreated} appointments (${data.seriesInfo.recurrenceDescription})`
        : "Appointment created successfully.";
      toast({ title: "Appointment Scheduled", description: desc });
      setNewAppointment(emptyNewAppointment());
      setIsNewPatient(false);
      setNewPatientData({ firstName: "", lastName: "", phone: "", email: "", insuranceProvider: "", insuranceId: "", policyNumber: "", groupNumber: "", effectiveDate: "" });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  // Cancel series mutation
  const cancelSeriesMutation = useMutation({
    mutationFn: async ({ seriesId, reason, notes, cancelledBy }: { seriesId: string; reason: string; notes?: string; cancelledBy?: string }) => {
      const res = await apiRequest("POST", `/api/appointments/series/${seriesId}/cancel`, { reason, notes, cancelledBy });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      setShowSeriesActionDialog(false);
      setSeriesActionAppointment(null);
      setCancelReason("");
      setCancelNotes("");
      setCancelledBy("");
      toast({ title: "Series Cancelled", description: `${data.cancelledCount} future appointments cancelled.` });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  // Delete series mutation
  const deleteSeriesMutation = useMutation({
    mutationFn: async ({ seriesId }: { seriesId: string }) => {
      const res = await apiRequest("DELETE", `/api/appointments/series/${seriesId}`);
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      setShowSeriesActionDialog(false);
      setSeriesActionAppointment(null);
      toast({ title: "Series Deleted", description: `${data.deletedCount} appointments deleted.` });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  // Cancel appointment mutation
  const cancelMutation = useMutation({
    mutationFn: async ({ id, reason, notes, cancelledBy }: { id: number; reason: string; notes?: string; cancelledBy?: string }) => {
      const res = await apiRequest("POST", `/api/appointments/${id}/cancel`, { reason, notes, cancelledBy });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      setShowCancelDialog(false);
      setSelectedAppointment(null);
      setCancelReason("");
      setCancelNotes("");
      setCancelledBy("");
      toast({ title: "Appointment Cancelled", description: "The appointment has been cancelled." });
    },
    onError: (err: Error) => {
      toast({ title: "Error", description: err.message, variant: "destructive" });
    },
  });

  const openRescheduleDialog = (apt: Appointment) => {
    const start = new Date(apt.startTime);
    setSelectedAppointment(apt);
    setRescheduleDate(toLocalDateInput(start));
    setRescheduleTime(`${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`);
    setRescheduleOverlap(false);
    setShowRescheduleDialog(true);
  };

  const rescheduleMutation = useMutation({
    mutationFn: async ({ id, startTime, confirmOverlap }: { id: number; startTime: string; confirmOverlap: boolean }) => {
      const res = await apiRequest("POST", `/api/appointments/${id}/reschedule`, { startTime, confirmOverlap });
      return res.json();
    },
    onSuccess: (data: any) => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      setShowRescheduleDialog(false);
      setSelectedAppointment(null);
      setRescheduleOverlap(false);
      const when = data?.startTime ? new Date(data.startTime) : null;
      toast({
        title: "Appointment Rescheduled",
        description: when ? `Moved to ${when.toLocaleDateString()} at ${formatTime(when)}.` : "The appointment has been moved.",
      });
    },
    onError: (err: Error) => {
      // The therapist is already booked then: ask instead of failing.
      if (/appointment_overlap/.test(err.message)) {
        setRescheduleOverlap(true);
        return;
      }
      // apiRequest errors read "400: {json}"; show the server's own sentence.
      let description = err.message;
      try { description = JSON.parse(err.message.replace(/^\d+:\s*/, "")).message || description; } catch { /* keep as is */ }
      toast({ title: "Could not reschedule", description, variant: "destructive" });
    },
  });

  const submitReschedule = () => {
    if (!selectedAppointment || !rescheduleDate || !rescheduleTime) return;
    const start = new Date(`${rescheduleDate}T${rescheduleTime}:00`);
    if (Number.isNaN(start.getTime())) return;
    rescheduleMutation.mutate({ id: selectedAppointment.id, startTime: start.toISOString(), confirmOverlap: rescheduleOverlap });
  };

  // Batch eligibility check mutation
  const batchEligibilityMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/eligibility/batch-check");
      return res.json();
    },
    onSuccess: (data: any) => {
      toast({
        title: "Batch Eligibility Check Complete",
        description: `Checked ${data.checked} patient(s): ${data.eligible} eligible, ${data.ineligible} ineligible, ${data.errors} error(s).`,
        duration: 8000,
      });
    },
    onError: (err: Error) => {
      toast({ title: "Batch Eligibility Check Failed", description: err.message, variant: "destructive" });
    },
  });

  // Check-in mutation
  const checkInMutation = useMutation({
    mutationFn: async (appointmentId: number) => {
      const res = await apiRequest("POST", `/api/appointments/${appointmentId}/check-in`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      toast({ title: "Checked In", description: "Patient has been checked in." });
    },
    onError: (err: Error) => {
      toast({ title: "Check-in Failed", description: err.message, variant: "destructive" });
    },
  });

  // Copay modal: intercept check-in clicks. The modal fetches expected copay
  // + payment methods, lets the user skip (with optional note) or proceed
  // without collecting, then calls back to fire the real check-in mutation.
  const [copayModalFor, setCopayModalFor] = useState<number | null>(null);
  const startCheckIn = (appointmentId: number) => setCopayModalFor(appointmentId);

  // Check-out mutation
  const checkOutMutation = useMutation({
    mutationFn: async (appointmentId: number) => {
      const res = await apiRequest("POST", `/api/appointments/${appointmentId}/check-out`);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/appointments"] });
      toast({ title: "Checked Out", description: "Patient has been checked out." });
    },
    onError: (err: Error) => {
      toast({ title: "Check-out Failed", description: err.message, variant: "destructive" });
    },
  });

  const handleCreateAppointment = async () => {
    // A therapist is required whenever the practice has any to choose from:
    // superbills, provider analytics and the SOAP-note handoff all key off
    // appointment.therapistId, so an unassigned appointment is a billing
    // dead end later. Checked FIRST so a validation miss never leaves behind
    // a newly created patient with no appointment. When the practice has no
    // therapist users at all (brand-new practice, or the demo before it had
    // one) the dialog says so and the appointment is saved unassigned
    // rather than making scheduling impossible.
    if (therapists.length > 0 && !selectedTherapistId) {
      toast({ title: "Select a therapist", description: "Choose who this appointment is with.", variant: "destructive" });
      return;
    }
    let patientId = newAppointment.patientId;

    // If creating a new patient, do that first
    if (isNewPatient) {
      if (!newPatientData.firstName.trim() || !newPatientData.lastName.trim()) {
        toast({ title: "Error", description: "Please enter the patient's first and last name", variant: "destructive" });
        return;
      }
      try {
        const res = await apiRequest("POST", "/api/patients", {
          firstName: newPatientData.firstName.trim(),
          lastName: newPatientData.lastName.trim(),
          phone: newPatientData.phone.trim() || null,
          email: newPatientData.email.trim() || null,
          // Optional insurance — only sent if the user filled them in.
          // Blank strings would otherwise persist as "" and confuse the
          // claim scrubber's "missing insurance" check.
          insuranceProvider: newPatientData.insuranceProvider.trim() || null,
          insuranceId: newPatientData.insuranceId.trim() || null,
          policyNumber: newPatientData.policyNumber.trim() || null,
          groupNumber: newPatientData.groupNumber.trim() || null,
          effectiveDate: newPatientData.effectiveDate || null,
        });
        const created = await res.json();
        patientId = String(created.id);
        queryClient.invalidateQueries({ queryKey: ["/api/patients"] });
      } catch (err: any) {
        toast({ title: "Error creating patient", description: err.message, variant: "destructive" });
        return;
      }
    } else if (!patientId) {
      toast({ title: "Error", description: "Please select a patient or add a new one", variant: "destructive" });
      return;
    }

    // Compute endTime from the chosen duration instead of the prior hardcoded
    // +1 hour. Default 60 if a stale state somehow lands here without one.
    // 45 minutes is the standard session length for this practice, so it is
    // the default rather than 60. Still editable per appointment.
    const durationMin = parseInt(newAppointment.durationMinutes, 10) || 45;
    const startDt = new Date(`${newAppointment.date}T${newAppointment.startTime}:00`);
    const endDt = new Date(startDt.getTime() + durationMin * 60_000);

    const payload: any = {
      patientId: parseInt(patientId),
      therapistId: selectedTherapistId || null,
      locationId: newAppointment.locationId ? parseInt(newAppointment.locationId) : null,
      // Catalog FK (if the user picked from the configured types) so reports
      // and analytics can roll up by canonical type. Null when the user used
      // the legacy fallback dropdown.
      appointmentTypeId: newAppointment.appointmentTypeId ? parseInt(newAppointment.appointmentTypeId, 10) : null,
      durationMinutes: durationMin,
      title: newAppointment.type,
      startTime: startDt.toISOString(),
      endTime: endDt.toISOString(),
      status: "scheduled",
      notes: newAppointment.notes || null,
      isTelehealth: !!newAppointment.isTelehealth,
    };

    if (newAppointment.recurrencePattern !== "none") {
      payload.recurrencePattern = newAppointment.recurrencePattern;
      if (newAppointment.recurrenceEndType === "occurrences") {
        payload.numberOfOccurrences = parseInt(newAppointment.numberOfOccurrences) || 12;
      } else if (newAppointment.recurrenceEndDate) {
        payload.recurrenceEndDate = new Date(newAppointment.recurrenceEndDate).toISOString();
      }
    }

    createMutation.mutate(payload);
  };

  const handleCancelAppointment = () => {
    if (!selectedAppointment || !cancelReason) {
      toast({ title: "Error", description: "Please select a cancellation reason", variant: "destructive" });
      return;
    }
    // Check if we're cancelling a whole series
    const seriesCancelId = (window as any).__cancelSeriesId;
    if (seriesCancelId) {
      delete (window as any).__cancelSeriesId;
      cancelSeriesMutation.mutate({
        seriesId: seriesCancelId,
        reason: cancelReason,
        notes: cancelNotes || undefined,
        cancelledBy: cancelledBy || undefined,
      });
      return;
    }
    cancelMutation.mutate({
      id: selectedAppointment.id,
      reason: cancelReason,
      notes: cancelNotes || undefined,
      cancelledBy: cancelledBy || undefined,
    });
  };

  /**
   * Open the unified Appointment Actions dialog. Triggered when the user
   * clicks the body of an appointment cell. Avoids the recurring-series
   * "this one vs all future" prompt that openCancelDialog uses, because
   * check-in is a per-instance action.
   */
  const openAppointmentActions = (apt: Appointment) => {
    setSelectedAppointment(apt);
    setShowApptActionsDialog(true);
  };

  const openCancelDialog = (apt: Appointment) => {
    // If this is a recurring appointment, ask whether to cancel this one or the whole series
    if ((apt as any).isRecurring && (apt as any).seriesId) {
      setSeriesActionAppointment(apt);
      setSeriesAction("cancel");
      setCancelReason("");
      setCancelNotes("");
      setCancelledBy("");
      setShowSeriesActionDialog(true);
    } else {
      setSelectedAppointment(apt);
      setCancelReason("");
      setCancelNotes("");
      setCancelledBy("");
      setShowCancelDialog(true);
    }
  };

  const handleSeriesActionSingle = () => {
    if (!seriesActionAppointment) return;
    setShowSeriesActionDialog(false);
    if (seriesAction === "cancel") {
      setSelectedAppointment(seriesActionAppointment);
      setShowCancelDialog(true);
    }
  };

  const handleSeriesActionAll = () => {
    if (!seriesActionAppointment || !(seriesActionAppointment as any).seriesId) return;
    if (seriesAction === "cancel") {
      setShowSeriesActionDialog(false);
      setSelectedAppointment(seriesActionAppointment);
      setShowCancelDialog(true);
      // We'll use a flag to distinguish series cancel from single cancel
    } else if (seriesAction === "delete") {
      deleteSeriesMutation.mutate({ seriesId: (seriesActionAppointment as any).seriesId });
    }
  };

  const navigateWeek = (dir: number) => {
    const d = new Date(currentDate);
    d.setDate(d.getDate() + dir * 7);
    setCurrentDate(d);
  };
  const navigateDay = (dir: number) => {
    const d = new Date(currentDate);
    d.setDate(d.getDate() + dir);
    setCurrentDate(d);
  };
  const navigateMonth = (dir: number) => {
    const d = new Date(currentDate);
    // Pin to day 1 first so e.g. Jan 31 → Feb 28 (not Mar 3 via overflow).
    d.setDate(1);
    d.setMonth(d.getMonth() + dir);
    setCurrentDate(d);
  };
  const formatDate = (date: Date) => date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const formatDateFull = (date: Date) => date.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  const formatMonthYear = (date: Date) => date.toLocaleDateString("en-US", { month: "long", year: "numeric" });

  // Filter appointments by selected location
  const filteredAppointments = filterLocationId === "all"
    ? appointments
    : appointments.filter(apt => (apt as any).locationId === parseInt(filterLocationId));

  // TIMEZONE: appointment start/end times are stored as UTC instants (the
  // dialog below sends `toISOString()`, the server stores the instant, and
  // every other surface — the month view, the patient-details banner, the
  // front desk — renders them with the browser's LOCAL getters). The day/week
  // grid and the lists used to read `getUTCHours()`/`getUTCDate()` instead,
  // so a 9:00 AM Eastern appointment (14:00Z) drew at 2:00 PM here while
  // the patient banner said 9:00 AM, and anything after 7 PM Eastern landed
  // on the next day's column. Everything on this page now uses local
  // getters, the same as the rest of the app (QA sweep 2026-11-18).
  const isSameLocalDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  const getAppointmentsForDate = (date: Date) =>
    filteredAppointments.filter(apt => isSameLocalDay(new Date(apt.startTime), date));

  const getAppointmentStyle = (apt: Appointment) => {
    const start = new Date(apt.startTime);
    const end = new Date(apt.endTime);
    const sh = start.getHours();
    const sm = start.getMinutes();
    const eh = end.getHours();
    const em = end.getMinutes();
    const top = Math.max(0, ((sh - 8) * 60 + sm) * (64 / 60));
    return { top: top + "px", height: blockHeightPx((eh - sh) * 60 + (em - sm)) + "px" };
  };

  const getStatusColor = (s: string) =>
    s === "completed" ? "bg-slate-200 text-slate-800" :
    s === "checked-out" ? "bg-slate-200 text-slate-800" :
    s === "in-session" ? "bg-amber-100 text-amber-900" :
    s === "checked_in" ? "bg-green-100 text-green-800" :
    s === "checked-in" ? "bg-green-100 text-green-800" :
    s === "scheduled" ? "bg-gray-100 text-gray-800" :
    s === "cancelled" ? "bg-red-100 text-red-800" :
    s === "no_show" ? "bg-orange-100 text-orange-800" :
    s === "no-show" ? "bg-orange-100 text-orange-800" :
    "bg-gray-100 text-gray-800";

  // Reviewer fix #4: derive a single status label from the timestamps + status
  // column so every view shows the same words. Includes in-session and no-show,
  // which previously fell through to generic strings.
  const getStatusLabel = (apt: any) => {
    if (apt.status === "cancelled") return "cancelled";
    if (apt.status === "no_show") return "no-show";
    if (apt.checkedOutAt) return "checked-out";
    if (apt.sessionStartedAt && !apt.sessionEndedAt) return "in-session";
    if (apt.checkedInAt) return "checked-in";
    return apt.status || "scheduled";
  };

  // Reviewer fix #4: distinct color per state, including in-session (amber) and
  // no-show (orange) which previously fell through to the generic scheduled
  // blue. Cancelled cells also get reduced opacity + strikethrough text in the
  // grid so they're obviously inactive without being invisible.
  const getCalendarBlockStyle = (apt: Appointment) => {
    const a = apt as any;
    if (apt.status === "cancelled") return "bg-red-100 border-l-4 border-red-500 text-red-900 opacity-70 line-through";
    if (apt.status === "no_show") return "bg-orange-100 border-l-4 border-orange-500 text-orange-900";
    if (a.checkedOutAt || apt.status === "completed") return "bg-slate-200 border-l-4 border-slate-500 text-slate-700";
    if (a.sessionStartedAt && !a.sessionEndedAt) return "bg-amber-100 border-l-4 border-amber-500 text-amber-900";
    if (a.checkedInAt || apt.status === "checked_in") return "bg-green-100 border-l-4 border-green-500 text-green-900";
    return "bg-blue-100 border-l-4 border-blue-500 text-blue-900";
  };

  const formatTime = (dt: string | Date) => {
    const d = new Date(dt);
    const h = d.getHours();
    const m = d.getMinutes();
    const ampm = h >= 12 ? "PM" : "AM";
    const h12 = h > 12 ? h - 12 : h === 0 ? 12 : h;
    return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
  };

  // Touch swipe support for day navigation on mobile
  const [touchStartX, setTouchStartX] = useState<number | null>(null);

  const handleTouchStart = (e: React.TouchEvent) => {
    setTouchStartX(e.touches[0].clientX);
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX === null) return;
    const touchEndX = e.changedTouches[0].clientX;
    const diff = touchStartX - touchEndX;
    // Swipe threshold of 50px
    if (Math.abs(diff) > 50) {
      if (view === "day") {
        navigateDay(diff > 0 ? 1 : -1);
      } else {
        navigateWeek(diff > 0 ? 1 : -1);
      }
    }
    setTouchStartX(null);
  };

  return (
    <div className="p-4 pt-16 pb-20 md:p-6 md:pt-6 md:pb-6">
      <div className="max-w-7xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4 md:mb-6">
          <div>
            <h1 className="text-xl md:text-2xl font-bold text-foreground">Calendar</h1>
            <p className="text-sm md:text-base text-muted-foreground">Manage your appointments and availability</p>
          </div>
          <div className="flex gap-2 items-center">
            {locations.length > 0 && (
              <Select value={filterLocationId} onValueChange={setFilterLocationId}>
                <SelectTrigger className="w-[160px] min-h-[44px] text-xs md:text-sm">
                  <Building2 className="w-3.5 h-3.5 mr-1 text-muted-foreground" />
                  <SelectValue placeholder="All Locations" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Locations</SelectItem>
                  {locations.map((loc: any) => (
                    <SelectItem key={loc.id} value={String(loc.id)}>{loc.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button
              variant="outline"
              onClick={() => batchEligibilityMutation.mutate()}
              disabled={batchEligibilityMutation.isPending}
              className="min-h-[44px] text-xs md:text-sm"
            >
              {batchEligibilityMutation.isPending ? (
                <Loader2 className="w-4 h-4 mr-1 md:mr-2 animate-spin" />
              ) : (
                <ShieldCheck className="w-4 h-4 mr-1 md:mr-2" />
              )}
              <span className="hidden sm:inline">Batch Eligibility</span>
              <span className="sm:hidden">Eligibility</span>
            </Button>
            <Button variant="outline" onClick={() => setShowAvailability(true)} className="min-h-[44px] text-xs md:text-sm">
              <Clock className="w-4 h-4 mr-1 md:mr-2" />
              <span className="hidden sm:inline">Availability</span>
              <span className="sm:hidden">Hours</span>
            </Button>
            <Dialog open={showNewAppointment} onOpenChange={setShowNewAppointment}>
              <DialogTrigger asChild>
                <Button className="min-h-[44px] text-xs md:text-sm"><Plus className="w-4 h-4 mr-1 md:mr-2" /><span className="hidden sm:inline">New Appointment</span><span className="sm:hidden">New</span></Button>
              </DialogTrigger>
              <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
                <DialogHeader>
                  <DialogTitle>Schedule New Appointment</DialogTitle>
                  <DialogDescription>Create a new {parseInt(newAppointment.durationMinutes, 10) || 45}-minute therapy session.</DialogDescription>
                </DialogHeader>
                <div className="space-y-4 py-4">
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <Label>Patient</Label>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-xs h-7 px-2"
                        onClick={() => {
                          setIsNewPatient(!isNewPatient);
                          if (!isNewPatient) {
                            setNewAppointment({ ...newAppointment, patientId: "" });
                          } else {
                            setNewPatientData({ firstName: "", lastName: "", phone: "", email: "", insuranceProvider: "", insuranceId: "", policyNumber: "", groupNumber: "", effectiveDate: "" });
                          }
                        }}
                      >
                        {isNewPatient ? "Select Existing Patient" : "+ New Patient"}
                      </Button>
                    </div>
                    {isNewPatient ? (
                      <div className="space-y-2 p-3 border rounded-md bg-muted/30">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <Label className="text-xs">First Name *</Label>
                            <Input
                              placeholder="First name"
                              value={newPatientData.firstName}
                              onChange={(e) => setNewPatientData({ ...newPatientData, firstName: e.target.value })}
                            />
                          </div>
                          <div>
                            <Label className="text-xs">Last Name *</Label>
                            <Input
                              placeholder="Last name"
                              value={newPatientData.lastName}
                              onChange={(e) => setNewPatientData({ ...newPatientData, lastName: e.target.value })}
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <Label className="text-xs">Phone</Label>
                            <Input
                              placeholder="Phone number"
                              value={newPatientData.phone}
                              onChange={(e) => setNewPatientData({ ...newPatientData, phone: e.target.value })}
                            />
                          </div>
                          <div>
                            <Label className="text-xs">Email</Label>
                            <Input
                              placeholder="Email address"
                              value={newPatientData.email}
                              onChange={(e) => setNewPatientData({ ...newPatientData, email: e.target.value })}
                            />
                          </div>
                        </div>
                        {/* Insurance fields — captured at scheduling time so the
                            patient is claim-ready from minute one. All optional;
                            blank values won't be sent. */}
                        <div className="grid grid-cols-2 gap-2 pt-2 border-t mt-2">
                          <div>
                            <Label className="text-xs">Insurance Provider</Label>
                            <Input
                              placeholder="e.g. Aetna"
                              value={newPatientData.insuranceProvider}
                              onChange={(e) => setNewPatientData({ ...newPatientData, insuranceProvider: e.target.value })}
                              data-testid="input-new-patient-insurance-provider"
                            />
                          </div>
                          <div>
                            <Label className="text-xs">Member ID</Label>
                            <Input
                              placeholder="Member ID"
                              value={newPatientData.insuranceId}
                              onChange={(e) => setNewPatientData({ ...newPatientData, insuranceId: e.target.value })}
                              data-testid="input-new-patient-insurance-id"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <Label className="text-xs">Policy #</Label>
                            <Input
                              placeholder="Policy"
                              value={newPatientData.policyNumber}
                              onChange={(e) => setNewPatientData({ ...newPatientData, policyNumber: e.target.value })}
                            />
                          </div>
                          <div>
                            <Label className="text-xs">Group #</Label>
                            <Input
                              placeholder="Group"
                              value={newPatientData.groupNumber}
                              onChange={(e) => setNewPatientData({ ...newPatientData, groupNumber: e.target.value })}
                            />
                          </div>
                          <div>
                            <Label className="text-xs">Effective Date</Label>
                            <Input
                              type="date"
                              value={newPatientData.effectiveDate}
                              onChange={(e) => setNewPatientData({ ...newPatientData, effectiveDate: e.target.value })}
                            />
                          </div>
                        </div>
                      </div>
                    ) : (
                      // Patient picker. Two fixes for the reviewer-reported "nothing in the dropdown":
                      //  1. modal={false} on Popover — shadcn/Radix bug: a Popover inside a Dialog
                      //     renders behind the Dialog overlay, making contents invisible.
                      //     modal={false} + explicit z-[60] escapes that.
                      //  2. Stronger affordance on the trigger button — explicit "Click to select
                      //     patient (N available)" label + bigger chevron — so it's obvious it's
                      //     interactive, not just placeholder text.
                      <Popover open={patientSearchOpen} onOpenChange={setPatientSearchOpen} modal={false}>
                        <PopoverTrigger asChild>
                          <Button
                            variant="outline"
                            role="combobox"
                            aria-expanded={patientSearchOpen}
                            className="w-full justify-between font-normal h-10"
                            data-testid="button-patient-picker"
                          >
                            {newAppointment.patientId
                              ? (() => {
                                  const p = patients.find((p: any) => String(p.id) === newAppointment.patientId);
                                  return p ? `${(p as any).firstName} ${(p as any).lastName}` : "Click to select patient";
                                })()
                              : (isNewPatient && newPatientData.firstName)
                                ? `${newPatientData.firstName} ${newPatientData.lastName} (new)`
                                : `Click to select patient (${pickablePatients.length} available)`}
                            <ChevronsUpDown className="ml-2 h-5 w-5 shrink-0 opacity-70" />
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent
                          className="w-[--radix-popover-trigger-width] p-0 z-[60]"
                          align="start"
                          sideOffset={4}
                        >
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
                                        setNewPatientData({ ...newPatientData, firstName, lastName });
                                        setNewAppointment({ ...newAppointment, patientId: "" });
                                        setPatientSearchOpen(false);
                                        setPatientSearch("");
                                      }}
                                    >
                                      <Plus className="mr-1 h-3 w-3" />
                                      Create new patient: "{patientSearch.trim()}"
                                    </Button>
                                  )}
                                  <p className="text-sm text-muted-foreground">
                                    {patientSearch.trim() ? "Or" : "No patient found."}
                                  </p>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                      setIsNewPatient(true);
                                      setPatientSearchOpen(false);
                                      setNewAppointment({ ...newAppointment, patientId: "" });
                                      setPatientSearch("");
                                    }}
                                  >
                                    <Plus className="mr-1 h-3 w-3" />
                                    Add New Patient Manually
                                  </Button>
                                </div>
                              </CommandEmpty>
                              <CommandGroup>
                                {pickablePatients.map((p: any) => (
                                  <CommandItem
                                    key={p.id}
                                    value={`${p.firstName} ${p.lastName}`}
                                    onSelect={() => {
                                      setNewAppointment({ ...newAppointment, patientId: String(p.id) });
                                      setPatientSearchOpen(false);
                                    }}
                                  >
                                    <Check
                                      className={`mr-2 h-4 w-4 ${
                                        newAppointment.patientId === String(p.id) ? "opacity-100" : "opacity-0"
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
                  <div className="space-y-2">
                    <Label>Therapist{therapists.length > 0 && <span className="text-red-500 ml-0.5">*</span>}</Label>
                    <Select value={selectedTherapistId} onValueChange={(v) => setNewAppointment({ ...newAppointment, therapistId: v })} disabled={therapists.length === 0}>
                      <SelectTrigger data-testid="select-therapist">
                        <SelectValue placeholder={therapists.length === 0 ? "No therapists available" : "Select a therapist"} />
                      </SelectTrigger>
                      <SelectContent>
                        {therapists.map((t: any) => (
                          <SelectItem key={t.id} value={String(t.id)}>
                            {t.firstName} {t.lastName}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {therapists.length === 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="therapist-empty-hint">
                        This practice has no therapist users yet, so the appointment will be saved without one.
                        Invite therapists under Settings to assign appointments.
                      </p>
                    )}
                  </div>
                  {locations.length > 0 && (
                    <div className="space-y-2">
                      <Label>Location</Label>
                      <Select value={newAppointment.locationId} onValueChange={(v) => setNewAppointment({ ...newAppointment, locationId: v })}>
                        <SelectTrigger><SelectValue placeholder="Select a location (optional)" /></SelectTrigger>
                        <SelectContent>
                          {locations.map((loc: any) => (
                            <SelectItem key={loc.id} value={String(loc.id)}>
                              <span className="flex items-center gap-1.5">
                                <Building2 className="w-3 h-3" />
                                {loc.name}
                              </span>
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label>Date</Label>
                      <Input type="date" value={newAppointment.date} onChange={(e) => setNewAppointment({ ...newAppointment, date: e.target.value })} />
                    </div>
                    <div className="space-y-2">
                      <Label>Start Time</Label>
                      <Select value={newAppointment.startTime} onValueChange={(v) => setNewAppointment({ ...newAppointment, startTime: v })}>
                        <SelectTrigger><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {HOURS.map((h) => (
                            <SelectItem key={h} value={String(h).padStart(2, "0") + ":00"}>
                              {h > 12 ? (h - 12) + ":00 PM" : h === 12 ? "12:00 PM" : h + ":00 AM"}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="space-y-2">
                      <Label>Session Type</Label>
                      {appointmentTypeOptions.length > 0 ? (
                        <Select
                          value={newAppointment.appointmentTypeId}
                          onValueChange={(v) => {
                            const chosen = appointmentTypeOptions.find((t: any) => String(t.id) === v);
                            setNewAppointment({
                              ...newAppointment,
                              appointmentTypeId: v,
                              // Mirror catalog name into the legacy title string so
                              // existing list views (which read appointment.title)
                              // keep showing something meaningful.
                              type: chosen?.name ?? newAppointment.type,
                              // Auto-set duration from the catalog row; user can
                              // still override below.
                              durationMinutes: chosen?.duration ? String(chosen.duration) : newAppointment.durationMinutes,
                            });
                          }}
                        >
                          <SelectTrigger><SelectValue placeholder="Select…" /></SelectTrigger>
                          <SelectContent>
                            {appointmentTypeOptions.filter((t: any) => t.isActive !== false).map((t: any) => (
                              <SelectItem key={t.id} value={String(t.id)}>
                                {t.name}{t.duration ? ` · ${t.duration} min` : ""}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        // Fallback: no types configured in the practice yet.
                        <Select value={newAppointment.type} onValueChange={(v) => setNewAppointment({ ...newAppointment, type: v })}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="Individual Therapy">Individual Therapy</SelectItem>
                            <SelectItem value="Family Therapy">Family Therapy</SelectItem>
                            <SelectItem value="Group Therapy">Group Therapy</SelectItem>
                            <SelectItem value="Initial Evaluation">Initial Evaluation</SelectItem>
                          </SelectContent>
                        </Select>
                      )}
                    </div>
                    <div className="space-y-2">
                      <Label>Duration</Label>
                      <Select
                        value={newAppointment.durationMinutes}
                        onValueChange={(v) => setNewAppointment({ ...newAppointment, durationMinutes: v })}
                      >
                        <SelectTrigger data-testid="select-duration"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="15">15 min</SelectItem>
                          <SelectItem value="30">30 min</SelectItem>
                          <SelectItem value="45">45 min</SelectItem>
                          <SelectItem value="60">60 min</SelectItem>
                          <SelectItem value="90">90 min</SelectItem>
                          <SelectItem value="120">120 min</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="space-y-2">
                    <Label>Notes (optional)</Label>
                    <Input placeholder="Any special notes..." value={newAppointment.notes} onChange={(e) => setNewAppointment({ ...newAppointment, notes: e.target.value })} />
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      id="new-appt-telehealth"
                      type="checkbox"
                      checked={!!newAppointment.isTelehealth}
                      onChange={(e) => setNewAppointment({ ...newAppointment, isTelehealth: e.target.checked })}
                      data-testid="checkbox-telehealth"
                    />
                    <Label htmlFor="new-appt-telehealth">Video visit (telehealth)</Label>
                  </div>
                  <div className="space-y-2">
                    <Label>Repeats</Label>
                    <Select value={newAppointment.recurrencePattern} onValueChange={(v) => setNewAppointment({ ...newAppointment, recurrencePattern: v as any })}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">Does not repeat</SelectItem>
                        <SelectItem value="weekly">Weekly</SelectItem>
                        <SelectItem value="biweekly">Every 2 weeks</SelectItem>
                        <SelectItem value="monthly">Monthly</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {newAppointment.recurrencePattern !== "none" && (
                    <div className="space-y-3 p-3 bg-blue-50 rounded-lg border border-blue-200">
                      <div className="flex items-center gap-2 text-sm font-medium text-blue-700">
                        <Repeat className="w-4 h-4" />
                        Recurring Appointment
                      </div>
                      <div className="space-y-2">
                        <Label>End After</Label>
                        <Select value={newAppointment.recurrenceEndType} onValueChange={(v) => setNewAppointment({ ...newAppointment, recurrenceEndType: v as any })}>
                          <SelectTrigger><SelectValue /></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="occurrences">Number of sessions</SelectItem>
                            <SelectItem value="endDate">End date</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      {newAppointment.recurrenceEndType === "occurrences" ? (
                        <div className="space-y-2">
                          <Label>Number of sessions (2-52)</Label>
                          <Input
                            type="number"
                            min="2"
                            max="52"
                            value={newAppointment.numberOfOccurrences}
                            onChange={(e) => setNewAppointment({ ...newAppointment, numberOfOccurrences: e.target.value })}
                          />
                        </div>
                      ) : (
                        <div className="space-y-2">
                          <Label>End Date</Label>
                          <Input
                            type="date"
                            value={newAppointment.recurrenceEndDate}
                            onChange={(e) => setNewAppointment({ ...newAppointment, recurrenceEndDate: e.target.value })}
                            min={newAppointment.date}
                          />
                        </div>
                      )}
                    </div>
                  )}
                </div>
                <DialogFooter>
                  <Button variant="outline" onClick={() => setShowNewAppointment(false)}>Cancel</Button>
                  <Button onClick={handleCreateAppointment} disabled={createMutation.isPending}>
                    {newAppointment.recurrencePattern !== "none" && <Repeat className="w-4 h-4 mr-2" />}
                    {newAppointment.recurrencePattern !== "none" ? "Schedule Series" : "Schedule"}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </div>
        </div>

        {/* Weekly cancellation summary */}
        <Card className="mb-3 md:mb-4 relative z-10">
          <CardContent className="py-2.5 md:py-3 px-3 md:px-6">
            <div className="flex flex-wrap items-center gap-2 md:gap-6 text-xs md:text-sm">
              <div className="flex items-center gap-1.5 md:gap-2">
                <CalendarX className="w-4 h-4 text-red-500" />
                <span className="font-medium">This Week:</span>
              </div>
              <div>
                <span className="font-semibold">{thisWeekCancelled}</span> cancelled of <span className="font-semibold">{thisWeekTotal}</span> total
              </div>
              <Badge variant={thisWeekRate > 20 ? "destructive" : "secondary"} className="text-[10px] md:text-xs">
                {thisWeekRate}% cancel rate
              </Badge>
            </div>
          </CardContent>
        </Card>

        {/* Pending Appointment Requests */}
        <div className="mb-6 empty:hidden">
          <AppointmentRequestQueue practiceId={1} />
        </div>

        {/* Navigation */}
        <Card className="mb-4 md:mb-6 relative z-10">
          <CardContent className="py-3 md:py-4 px-3 md:px-6">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto justify-between sm:justify-start">
                <div className="flex items-center gap-1.5">
                  <Button variant="outline" size="sm" className="min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0" onClick={() => view === "month" ? navigateMonth(-1) : view === "week" ? navigateWeek(-1) : navigateDay(-1)}><ChevronLeft className="w-4 h-4" /></Button>
                  <Button variant="outline" size="sm" className="min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0" onClick={() => view === "month" ? navigateMonth(1) : view === "week" ? navigateWeek(1) : navigateDay(1)}><ChevronRight className="w-4 h-4" /></Button>
                  <Button variant="outline" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => setCurrentDate(new Date())}>Today</Button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 sm:hidden">
                  <Button variant={view === "day" ? "default" : "outline"} size="sm" className="min-h-[44px] text-xs" onClick={() => setView("day")}>Day</Button>
                  <Button variant={view === "week" ? "default" : "outline"} size="sm" className="min-h-[44px] text-xs" onClick={() => setView("week")}>Week</Button>
                  <Button variant={view === "month" ? "default" : "outline"} size="sm" className="min-h-[44px] text-xs" onClick={() => setView("month")}>Month</Button>
                </div>
              </div>
              <h2 className="text-sm md:text-lg font-semibold text-center">
                {view === "month"
                  ? formatMonthYear(currentDate)
                  : view === "week"
                    ? formatDate(weekDates[0]) + " - " + formatDate(weekDates[6]) + ", " + weekDates[0].getFullYear()
                    : formatDateFull(currentDate)}
              </h2>
              <div className="hidden sm:flex items-center gap-2">
                <Button variant={view === "day" ? "default" : "outline"} size="sm" onClick={() => setView("day")}>Day</Button>
                <Button variant={view === "week" ? "default" : "outline"} size="sm" onClick={() => setView("week")}>Week</Button>
                <Button variant={view === "month" ? "default" : "outline"} size="sm" onClick={() => setView("month")}>Month</Button>
              </div>
            </div>
          </CardContent>
        </Card>

        {/* Calendar Grid */}
        <Card>
          <CardContent className="p-0" onTouchStart={handleTouchStart} onTouchEnd={handleTouchEnd}>
            {/* MONTH VIEW (desktop) — 6-week grid with appointment count + first
                couple of appointments per day. Click a day to drill into day view. */}
            {view === "month" && (
              <div className="hidden md:block">
                <div className="grid grid-cols-7 border-b bg-slate-50 dark:bg-slate-900">
                  {DAYS.map((label) => (
                    <div key={label} className="p-2 text-center text-xs font-medium text-slate-500 border-r last:border-r-0">
                      {label.slice(0, 3)}
                    </div>
                  ))}
                </div>
                <div className="grid grid-cols-7">
                  {monthGridDates.map((date, ci) => {
                    const isCurrentMonth = date.getMonth() === currentDate.getMonth();
                    const isToday = date.toDateString() === new Date().toDateString();
                    const dayAppointments = filteredAppointments.filter((apt) => {
                      const start = new Date(apt.startTime);
                      return start.toDateString() === date.toDateString();
                    });
                    return (
                      <div
                        key={ci}
                        onClick={() => { setCurrentDate(date); setView("day"); }}
                        className={
                          "min-h-[110px] border-r border-b last:border-r-0 p-1.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors " +
                          (isCurrentMonth ? "" : "bg-slate-50/60 dark:bg-slate-900/40 ") +
                          (isToday ? "ring-2 ring-blue-500 ring-inset " : "")
                        }
                        data-testid={`month-cell-${date.toISOString().split('T')[0]}`}
                      >
                        <div className="flex items-center justify-between mb-1">
                          <span
                            className={
                              "text-xs font-medium " +
                              (isToday
                                ? "text-blue-600 dark:text-blue-400 font-bold"
                                : isCurrentMonth
                                  ? "text-slate-700 dark:text-slate-200"
                                  : "text-slate-400 dark:text-slate-600")
                            }
                          >
                            {date.getDate()}
                          </span>
                          {dayAppointments.length > 0 && (
                            <span className="text-[10px] text-slate-500 dark:text-slate-400">
                              {dayAppointments.length}
                            </span>
                          )}
                        </div>
                        <div className="space-y-0.5">
                          {dayAppointments.slice(0, 3).map((apt) => {
                            const start = new Date(apt.startTime);
                            const timeStr = start.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
                            const patient = patients.find((p) => p.id === apt.patientId);
                            const patientName = patient
                              ? `${(patient as any).firstName} ${(patient as any).lastName}`
                              : "Patient";
                            const isCancelled = apt.status === "cancelled";
                            return (
                              <div
                                key={apt.id}
                                className={
                                  "text-[10px] px-1 py-0.5 rounded truncate " +
                                  (isCancelled
                                    ? "bg-slate-100 dark:bg-slate-800 text-slate-400 line-through"
                                    : "bg-blue-100 dark:bg-blue-900/40 text-blue-800 dark:text-blue-200")
                                }
                                title={`${timeStr} — ${patientName}`}
                              >
                                {timeStr} {patientName}
                              </div>
                            );
                          })}
                          {dayAppointments.length > 3 && (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 px-1">
                              +{dayAppointments.length - 3} more
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* MONTH VIEW (mobile fallback) — month is unwieldy on a phone;
                steer the user to Day view. */}
            {view === "month" && (
              <div className="md:hidden p-4 text-center text-sm text-slate-500 dark:text-slate-400">
                Month view is best on desktop.
                <div className="mt-3 flex justify-center gap-2">
                  <Button variant="default" size="sm" onClick={() => setView("day")}>Switch to Day</Button>
                  <Button variant="outline" size="sm" onClick={() => setView("week")}>Switch to Week</Button>
                </div>
              </div>
            )}

            {view === "week" && (
              <div className="hidden md:grid grid-cols-[4rem_repeat(7,minmax(0,1fr))] border-b">
                <div className="w-16 border-r" />
                {weekDates.map((date, i) => (
                  <div key={i} className={"p-2 text-center border-r last:border-r-0 " + (date.toDateString() === new Date().toDateString() ? "bg-blue-50" : "")}>
                    <div className="text-sm text-slate-500">{DAYS[date.getDay()].slice(0, 3)}</div>
                    <div className={"text-lg font-semibold " + (date.toDateString() === new Date().toDateString() ? "text-blue-600" : "")}>{date.getDate()}</div>
                  </div>
                ))}
              </div>
            )}
            {/* Desktop: traditional time grid */}
            <div className={"hidden relative " + (view === "month" ? "" : "md:block")}>
              <div className={"grid " + (view === "week" ? "grid-cols-[4rem_repeat(7,minmax(0,1fr))]" : "grid-cols-[4rem_minmax(0,1fr)]")}>
                <div className="w-16 border-r">
                  {HOURS.map((h) => (
                    <div key={h} className="h-16 border-b text-xs text-slate-500 text-right pr-2 pt-1">
                      {h > 12 ? (h - 12) + " PM" : h === 12 ? "12 PM" : h + " AM"}
                    </div>
                  ))}
                </div>
                {(view === "week" ? weekDates : [currentDate]).map((date, ci) => (
                  <div key={ci} className="relative border-r last:border-r-0">
                    {HOURS.map((h) => (<div key={h} className="h-16 border-b" />))}
                    {getAppointmentsForDate(date).map((apt) => {
                      const statusLabel = getStatusLabel(apt as any);
                      return (
                      <div
                        key={apt.id}
                        className={"absolute rounded-lg " + (view === "week" ? "left-px right-px px-0.5 py-0.5 !border-l-[3px]" : "left-1 right-1 p-2") + " overflow-hidden cursor-pointer hover:ring-2 hover:ring-blue-300 transition " + getCalendarBlockStyle(apt)}
                        style={getAppointmentStyle(apt)}
                        onClick={() => {
                          // Reviewer fix #4: open the unified actions dialog from
                          // grid blocks too (was opening only the Cancel dialog).
                          // Cancelled still gets a toast — no actions are available
                          // on a cancelled appointment.
                          if (apt.status !== "cancelled") {
                            openAppointmentActions(apt);
                          } else {
                            toast({ title: apt.title || "Appointment", description: `Cancelled: ${apt.cancellationReason || "N/A"}` });
                          }
                        }}
                        data-testid={`grid-cell-appointment-${apt.id}`}
                      >
                        {(() => {
                          const patient = patients.find((p: any) => p.id === apt.patientId);
                          const name = patient
                            ? `${(patient as any).firstName} ${(patient as any).lastName}`
                            : (apt.title || "Appointment");
                          const therapist = apt.therapistId ? therapists.find((t: any) => t.id === apt.therapistId) : undefined;
                          const loc = (apt as any).locationId ? locations.find((l: any) => l.id === (apt as any).locationId) : undefined;
                          const details =
                            (apt.title ? ` · ${apt.title}` : "") +
                            (therapist ? ` - ${therapist.firstName}` : "") +
                            (loc ? ` @ ${loc.name}` : "") +
                            (apt.status === "cancelled" ? ` (Cancelled${(apt as any).cancelledBy ? ` by ${(apt as any).cancelledBy === "patient" ? "Patient" : "Staff"}` : ""})` : "");
                          const badgeClass = "text-[9px] px-1.5 py-0.5 rounded-full font-semibold leading-tight flex-shrink-0 " + getStatusColor(statusLabel);
                          if (view === "week") {
                            // Week columns are narrow, so the layout is budgeted
                            // against the block's height (see lib/calendarBlock):
                            // the name wraps to as many lines as fit, and the
                            // time and status always keep their own row below it,
                            // even in a 30 minute block.
                            const minutes = (new Date(apt.endTime).getTime() - new Date(apt.startTime).getTime()) / 60000;
                            const lines = weekNameLines(blockHeightPx(minutes));
                            const clamp = { 1: "line-clamp-1", 2: "line-clamp-2", 3: "line-clamp-3" }[lines];
                            const [clock, meridiem] = formatTime(apt.startTime).split(" ");
                            return (
                              <div title={`${name} — ${formatTime(apt.startTime)} — ${statusLabel}${details}`}>
                                <div className={"text-[11px] leading-[13px] font-medium break-words " + clamp}>
                                  {(apt as any).isRecurring && <Repeat className="w-3 h-3 inline mr-0.5 align-[-2px]" />}
                                  {name}
                                </div>
                                <div className="mt-px flex items-center gap-0.5 text-[10px] leading-[12px] text-slate-600 whitespace-nowrap min-w-0">
                                  <span className="flex-shrink-0">
                                    {clock}
                                    {meridiem && <span className="hidden xl:inline"> {meridiem}</span>}
                                  </span>
                                  <span
                                    data-testid={`grid-cell-status-${apt.id}`}
                                    className={"text-[9px] leading-[12px] px-0.5 rounded-full font-semibold min-w-0 truncate " + getStatusColor(statusLabel)}
                                  >
                                    {String(statusLabel).replace(/_/g, " ")}
                                  </span>
                                </div>
                              </div>
                            );
                          }
                          return (
                            <>
                              <div className="flex items-start justify-between gap-1">
                                <div className="text-xs font-medium truncate flex items-center gap-1 min-w-0">
                                  {(apt as any).isRecurring && <Repeat className="w-3 h-3 flex-shrink-0" />}
                                  {name}
                                </div>
                                {/* Status badge — always visible on the grid block so
                                    checked-in / in-session / cancelled / no-show are
                                    immediately distinguishable without hovering. */}
                                <span className={badgeClass}>{statusLabel}</span>
                              </div>
                              <div className="text-xs text-slate-600 truncate">
                                {formatTime(apt.startTime)}
                                {details}
                              </div>
                            </>
                          );
                        })()}
                      </div>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>

            {/* Mobile: stacked appointment cards */}
            <div className="md:hidden p-3">
              {view === "week" && (
                <div className="flex gap-2 mb-3 overflow-x-auto pb-2 -mx-1 px-1">
                  {weekDates.map((date, i) => (
                    <button
                      key={i}
                      onClick={() => { setCurrentDate(date); setView("day"); }}
                      className={`flex-shrink-0 flex flex-col items-center px-3 py-2 rounded-lg min-w-[52px] min-h-[44px] transition-colors ${
                        date.toDateString() === new Date().toDateString()
                          ? "bg-blue-100 text-blue-700 font-semibold"
                          : "bg-slate-50 text-slate-600"
                      }`}
                    >
                      <span className="text-[10px] uppercase">{DAYS[date.getDay()].slice(0, 3)}</span>
                      <span className="text-sm font-semibold">{date.getDate()}</span>
                      {getAppointmentsForDate(date).length > 0 && (
                        <span className="w-1.5 h-1.5 rounded-full bg-blue-500 mt-0.5" />
                      )}
                    </button>
                  ))}
                </div>
              )}
              {(() => {
                const datesToShow = view === "day" ? [currentDate] : weekDates;
                const allApts = datesToShow.flatMap(d => getAppointmentsForDate(d));
                const sorted = allApts.sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());
                if (sorted.length === 0) {
                  return (
                    <div className="flex flex-col items-center justify-center py-12 text-center">
                      <CalendarX className="h-10 w-10 text-muted-foreground mb-3" />
                      <h3 className="text-base font-semibold text-foreground mb-1">No appointments {view === "day" ? "today" : "this week"}</h3>
                      <p className="text-sm text-muted-foreground mb-4">Schedule a session to get started.</p>
                      <Button size="sm" onClick={() => setShowNewAppointment(true)}>
                        <Plus className="w-4 h-4 mr-2" />
                        New Appointment
                      </Button>
                    </div>
                  );
                }
                return (
                  <div className="space-y-2">
                    {sorted.map((apt) => {
                      const a = apt as any;
                      const statusLabel = getStatusLabel(a);
                      return (
                      <div
                        key={apt.id}
                        className={`rounded-lg p-3 cursor-pointer hover:ring-2 hover:ring-blue-300 transition ${getCalendarBlockStyle(apt)}`}
                        onClick={() => openAppointmentActions(apt)}
                        data-testid={`appointment-cell-${apt.id}`}
                      >
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 min-w-0">
                            {a.isRecurring && <Repeat className="w-3.5 h-3.5 flex-shrink-0" />}
                            <span className="font-medium text-sm truncate">
                              {(() => {
                                const patient = patients.find((p: any) => p.id === apt.patientId);
                                return patient
                                  ? `${(patient as any).firstName} ${(patient as any).lastName}`
                                  : (apt.title || "Appointment");
                              })()}
                            </span>
                          </div>
                          <Badge className={`${getStatusColor(statusLabel)} text-[10px] flex-shrink-0 ml-2`}>
                            {statusLabel}
                          </Badge>
                        </div>
                        <div className="text-xs text-slate-600 mt-1">
                          {formatTime(apt.startTime)} - {formatTime(apt.endTime)}
                          {apt.title && ` · ${apt.title}`}
                          {apt.therapistId && (() => {
                            const therapist = therapists.find((t: any) => t.id === apt.therapistId);
                            return therapist ? ` | ${therapist.firstName}` : "";
                          })()}
                        </div>
                        {a.checkedInAt && (
                          <div className="text-[10px] text-slate-500 mt-1">
                            Checked in: {new Date(a.checkedInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            {a.checkedOutAt && ` | Out: ${new Date(a.checkedOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                          </div>
                        )}
                        {apt.status !== "cancelled" && (
                          <div className="flex items-center gap-2 mt-2">
                            {!a.checkedInAt && apt.status === "scheduled" && (
                              <Button
                                size="sm"
                                className="h-7 text-xs bg-green-600 hover:bg-green-700"
                                onClick={(e) => { e.stopPropagation(); startCheckIn(apt.id); }}
                                disabled={checkInMutation.isPending}
                              >
                                <LogIn className="w-3 h-3 mr-1" />Check In
                              </Button>
                            )}
                            {a.checkedInAt && !a.checkedOutAt && (
                              <Button
                                size="sm"
                                className="h-7 text-xs bg-blue-600 hover:bg-blue-700"
                                onClick={(e) => { e.stopPropagation(); checkOutMutation.mutate(apt.id); }}
                                disabled={checkOutMutation.isPending}
                              >
                                <LogOut className="w-3 h-3 mr-1" />Check Out
                              </Button>
                            )}
                            {!a.checkedOutAt && (
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-7 text-xs"
                                onClick={(e) => { e.stopPropagation(); openCancelDialog(apt); }}
                              >
                                <XCircle className="w-3 h-3 mr-1" />Cancel
                              </Button>
                            )}
                          </div>
                        )}
                      </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          </CardContent>
        </Card>

        {/* Today's Appointments - Quick Check-In/Out Dashboard */}
        {(() => {
          const today = new Date();
          const todayAppts = filteredAppointments
            .filter(apt => isSameLocalDay(new Date(apt.startTime), today) && apt.status !== "cancelled")
            .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

          if (todayAppts.length === 0) return null;

          return (
            <Card className="mt-4 md:mt-6">
              <CardHeader className="px-4 md:px-6 pb-2">
                <CardTitle className="text-base md:text-lg flex items-center gap-2">
                  <CalendarCheck className="w-5 h-5 text-green-600" />
                  Today's Appointments
                  <Badge variant="secondary" className="ml-2 text-xs">{todayAppts.length}</Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="px-4 md:px-6">
                <div className="space-y-2">
                  {todayAppts.map((apt) => {
                    const a = apt as any;
                    const statusLabel = getStatusLabel(a);
                    const patient = patients.find((p: any) => p.id === apt.patientId);
                    const patientName = patient ? `${patient.firstName} ${patient.lastName}` : (apt.title || "Appointment");
                    return (
                      <div
                        key={apt.id}
                        className="flex flex-col sm:flex-row sm:items-center justify-between p-3 rounded-lg border gap-2 cursor-pointer hover:ring-2 hover:ring-blue-300 transition"
                        onClick={() => openAppointmentActions(apt)}
                        data-testid={`appointment-row-${apt.id}`}
                      >
                        <div className="flex items-center gap-3">
                          <div className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${
                            a.checkedOutAt ? "bg-slate-200" :
                            a.checkedInAt ? "bg-green-100" :
                            "bg-blue-100"
                          }`}>
                            {a.checkedOutAt ? (
                              <Check className="w-4 h-4 text-slate-600" />
                            ) : a.checkedInAt ? (
                              <LogIn className="w-4 h-4 text-green-600" />
                            ) : (
                              <User className="w-4 h-4 text-blue-600" />
                            )}
                          </div>
                          <div>
                            <div className="font-medium text-sm">{patientName}</div>
                            <div className="text-xs text-slate-500">
                              {formatTime(apt.startTime)} - {formatTime(apt.endTime)}
                              {apt.title && ` | ${apt.title}`}
                            </div>
                            {a.checkedInAt && (
                              <div className="text-[10px] text-slate-400">
                                In: {new Date(a.checkedInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                {a.checkedOutAt && ` | Out: ${new Date(a.checkedOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 ml-12 sm:ml-0">
                          <Badge className={`${getStatusColor(statusLabel)} text-[10px] md:text-xs`}>{statusLabel}</Badge>
                          {!a.checkedInAt && (apt.status === "scheduled" || apt.status === "checked_in") && (
                            <Button
                              size="sm"
                              className="h-8 text-xs bg-green-600 hover:bg-green-700"
                              onClick={(e) => { e.stopPropagation(); startCheckIn(apt.id); }}
                              disabled={checkInMutation.isPending}
                            >
                              <LogIn className="w-3.5 h-3.5 mr-1" />Check In
                            </Button>
                          )}
                          {a.checkedInAt && !a.checkedOutAt && (
                            <Button
                              size="sm"
                              className="h-8 text-xs bg-blue-600 hover:bg-blue-700"
                              onClick={(e) => { e.stopPropagation(); checkOutMutation.mutate(apt.id); }}
                              disabled={checkOutMutation.isPending}
                            >
                              <LogOut className="w-3.5 h-3.5 mr-1" />Check Out
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </CardContent>
            </Card>
          );
        })()}

        {/* Upcoming Appointments */}
        <Card className="mt-4 md:mt-6">
          <CardHeader className="px-4 md:px-6"><CardTitle className="text-base md:text-lg">Upcoming Appointments</CardTitle></CardHeader>
          <CardContent className="px-4 md:px-6">
            <div className="space-y-2 md:space-y-4">
              {appointments
                .filter(a => new Date(a.startTime) >= new Date() && a.status !== "cancelled")
                .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
                .slice(0, 5)
                .map((apt) => {
                  const a = apt as any;
                  const statusLabel = getStatusLabel(a);
                  return (
                  <div key={apt.id} className="flex flex-col sm:flex-row sm:items-center justify-between p-3 md:p-4 bg-slate-50 rounded-lg gap-2 md:gap-4">
                    <div className="flex items-center gap-3 md:gap-4">
                      <div className={`w-9 h-9 md:w-10 md:h-10 rounded-full flex items-center justify-center flex-shrink-0 ${
                        a.checkedOutAt ? "bg-slate-200" : a.checkedInAt ? "bg-green-100" : "bg-blue-100"
                      }`}>
                        {a.checkedOutAt ? (
                          <Check className="w-4 h-4 md:w-5 md:h-5 text-slate-600" />
                        ) : a.checkedInAt ? (
                          <LogIn className="w-4 h-4 md:w-5 md:h-5 text-green-600" />
                        ) : (
                          <User className="w-4 h-4 md:w-5 md:h-5 text-blue-600" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="font-medium text-sm md:text-base flex items-center gap-1">
                          {a.isRecurring && <Repeat className="w-3.5 h-3.5 text-blue-500 flex-shrink-0" />}
                          <span className="truncate">
                            {(() => {
                              const patient = patients.find((p: any) => p.id === apt.patientId);
                              return patient
                                ? `${(patient as any).firstName} ${(patient as any).lastName}`
                                : (apt.title || "Appointment");
                            })()}
                          </span>
                        </div>
                        <div className="text-xs md:text-sm text-slate-600 truncate">
                          {new Date(apt.startTime).toLocaleDateString()} at {formatTime(apt.startTime)} - {formatTime(apt.endTime)}
                          {apt.title && ` · ${apt.title}`}
                          {apt.therapistId && (() => {
                            const therapist = therapists.find((t: any) => t.id === apt.therapistId);
                            return therapist ? ` | ${therapist.firstName} ${therapist.lastName}` : "";
                          })()}
                        </div>
                        {a.checkedInAt && (
                          <div className="text-[10px] text-slate-400">
                            In: {new Date(a.checkedInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            {a.checkedOutAt && ` | Out: ${new Date(a.checkedOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 ml-12 sm:ml-0">
                      <Badge className={`${getStatusColor(statusLabel)} text-[10px] md:text-xs`}>{statusLabel}</Badge>
                      {!a.checkedInAt && apt.status === "scheduled" && (
                        <Button size="sm" className="min-h-[44px] sm:min-h-0 bg-green-600 hover:bg-green-700" onClick={(e) => { e.stopPropagation(); startCheckIn(apt.id); }} disabled={checkInMutation.isPending}>
                          <LogIn className="w-4 h-4 mr-1" />Check In
                        </Button>
                      )}
                      {a.checkedInAt && !a.checkedOutAt && (
                        <Button size="sm" className="min-h-[44px] sm:min-h-0 bg-blue-600 hover:bg-blue-700" onClick={(e) => { e.stopPropagation(); checkOutMutation.mutate(apt.id); }} disabled={checkOutMutation.isPending}>
                          <LogOut className="w-4 h-4 mr-1" />Check Out
                        </Button>
                      )}
                      {!a.checkedOutAt && (
                        <Button variant="outline" size="sm" className="min-h-[44px] sm:min-h-0" onClick={(e) => { e.stopPropagation(); openCancelDialog(apt); }}>
                          <XCircle className="w-4 h-4 mr-1" />Cancel
                        </Button>
                      )}
                    </div>
                  </div>
                  );
                })}
              {appointments.filter(a => new Date(a.startTime) >= new Date() && a.status !== "cancelled").length === 0 && (
                <div className="flex flex-col items-center justify-center py-8 md:py-12 text-center">
                  <ClipboardList className="h-10 w-10 md:h-12 md:w-12 text-muted-foreground mb-3 md:mb-4" />
                  <h3 className="text-base md:text-lg font-semibold mb-2">No upcoming appointments</h3>
                  <p className="text-muted-foreground mb-4 md:mb-6 max-w-md text-sm">
                    Schedule your first appointment to start managing your calendar.
                  </p>
                  <Button onClick={() => setShowNewAppointment(true)} className="w-full sm:w-auto min-h-[44px]">
                    <Plus className="w-4 h-4 mr-2" />
                    Schedule an Appointment
                  </Button>
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Appointment Actions Dialog — opens when the user clicks an
            appointment cell. Surfaces Check In / Check Out / Cancel in one
            obvious place, solving the original reviewer complaint that the
            per-cell Check In button was easy to miss. */}
        <Dialog open={showApptActionsDialog} onOpenChange={setShowApptActionsDialog}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>
                {(() => {
                  if (!selectedAppointment) return "Appointment";
                  const patient = patients.find((p: any) => p.id === selectedAppointment.patientId);
                  return patient
                    ? `${(patient as any).firstName} ${(patient as any).lastName}`
                    : (selectedAppointment.title || "Appointment");
                })()}
              </DialogTitle>
              <DialogDescription>
                {selectedAppointment && (() => {
                  const date = new Date(selectedAppointment.startTime).toLocaleDateString();
                  const time = formatTime(selectedAppointment.startTime);
                  const title = selectedAppointment.title ? ` · ${selectedAppointment.title}` : '';
                  const a = selectedAppointment as any;
                  const status = a.checkedOutAt ? 'Completed'
                    : a.sessionEndedAt ? 'Session ended'
                    : a.sessionStartedAt ? 'In session'
                    : a.checkedInAt ? 'Checked in'
                    : selectedAppointment.status === 'cancelled' ? 'Cancelled'
                    : 'Scheduled';
                  return <>{date} at {time}{title} · <strong>{status}</strong></>;
                })()}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-2">
              {selectedAppointment && (() => {
                const a = selectedAppointment as any;
                const isCancelled = selectedAppointment.status === 'cancelled';
                const canCheckIn = !isCancelled && !a.checkedInAt;
                const canCheckOut = !isCancelled && a.checkedInAt && !a.checkedOutAt;
                return (
                  <>
                    {a.isTelehealth && !isCancelled && (
                      <Button
                        size="lg"
                        className="w-full text-base"
                        onClick={() => { setShowApptActionsDialog(false); setLocation(`/telehealth/visit/${selectedAppointment.id}`); }}
                        data-testid="button-actions-start-video"
                      >
                        Start video visit
                      </Button>
                    )}
                    {canCheckIn && (
                      <Button
                        size="lg"
                        className="w-full bg-green-600 hover:bg-green-700 text-base"
                        onClick={() => { setShowApptActionsDialog(false); startCheckIn(selectedAppointment.id); }}
                        disabled={checkInMutation.isPending}
                        data-testid="button-actions-check-in"
                      >
                        <LogIn className="w-5 h-5 mr-2" />Check In
                      </Button>
                    )}
                    {canCheckOut && (
                      <Button
                        size="lg"
                        className="w-full bg-blue-600 hover:bg-blue-700 text-base"
                        onClick={() => { setShowApptActionsDialog(false); checkOutMutation.mutate(selectedAppointment.id); }}
                        disabled={checkOutMutation.isPending}
                        data-testid="button-actions-check-out"
                      >
                        <LogOut className="w-5 h-5 mr-2" />Check Out
                      </Button>
                    )}
                    {a.checkedInAt && (
                      <div className="text-xs text-slate-500 px-1">
                        Checked in at {new Date(a.checkedInAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                        {a.checkedOutAt && ` · Checked out at ${new Date(a.checkedOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`}
                      </div>
                    )}
                    {!isCancelled && (
                      <Button
                        variant="outline"
                        className="w-full border-purple-200 hover:bg-purple-50 hover:border-purple-300 text-purple-900"
                        onClick={() => selfPayMutation.mutate(selectedAppointment.id)}
                        disabled={selfPayMutation.isPending}
                        data-testid="button-actions-self-pay-invoice"
                      >
                        <DollarSign className="w-4 h-4 mr-2" />
                        {selfPayMutation.isPending ? 'Generating…' : 'Send self-pay invoice'}
                      </Button>
                    )}
                    {selfPayLink && selfPayLink.appointmentId === selectedAppointment.id && (
                      <div className="rounded-md border border-purple-200 bg-purple-50 p-3 text-xs space-y-2">
                        <div className="font-medium text-purple-900">
                          Self-pay link ready · ${selfPayLink.amount}
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            readOnly
                            value={selfPayLink.url}
                            className="flex-1 px-2 py-1 text-[11px] rounded border border-purple-200 bg-white font-mono"
                            onFocus={(e) => e.currentTarget.select()}
                          />
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => {
                              navigator.clipboard?.writeText(selfPayLink.url);
                              toast({ title: 'Link copied to clipboard' });
                            }}
                          >
                            Copy
                          </Button>
                        </div>
                      </div>
                    )}
                    {/* Write the note without leaving the schedule: opens the
                        SOAP editor with this visit's patient and date already
                        selected. Hidden for a cancelled visit — there is no
                        session to document. */}
                    {!isCancelled && (
                      <Button
                        variant="default"
                        className="w-full"
                        onClick={() => {
                          setShowApptActionsDialog(false);
                          const params = new URLSearchParams({
                            patientId: String(a.patientId),
                            appointmentId: String(a.id),
                          });
                          if (a.startTime) {
                            // Local calendar day — the UTC day is tomorrow for evening sessions.
                            params.set('date', toLocalDateInput(new Date(a.startTime)));
                          }
                          setLocation(`/soap-notes?${params.toString()}`);
                        }}
                        data-testid="button-actions-write-note"
                      >
                        <FileText className="w-4 h-4 mr-2" />Write Session Note
                      </Button>
                    )}
                    {canCheckIn && !a.sessionStartedAt && selectedAppointment.status !== 'completed' && (
                      <Button
                        variant="outline"
                        className="w-full"
                        onClick={() => { setShowApptActionsDialog(false); openRescheduleDialog(selectedAppointment); }}
                        data-testid="button-actions-reschedule"
                      >
                        <CalendarClock className="w-4 h-4 mr-2" />Reschedule
                      </Button>
                    )}
                    {!isCancelled && !a.checkedOutAt && (
                      <Button
                        variant="outline"
                        className="w-full"
                        onClick={() => { setShowApptActionsDialog(false); openCancelDialog(selectedAppointment); }}
                        data-testid="button-actions-cancel-appointment"
                      >
                        <XCircle className="w-4 h-4 mr-2" />Cancel Appointment
                      </Button>
                    )}
                  </>
                );
              })()}
            </div>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setShowApptActionsDialog(false)}>Close</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Reschedule Appointment Dialog */}
        <Dialog open={showRescheduleDialog} onOpenChange={(open) => { setShowRescheduleDialog(open); if (!open) setRescheduleOverlap(false); }}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Reschedule Appointment</DialogTitle>
              <DialogDescription>
                {selectedAppointment && (() => {
                  const patient = patients.find((p: any) => p.id === selectedAppointment.patientId);
                  const who = patient ? `${(patient as any).firstName} ${(patient as any).lastName}` : (selectedAppointment.title || "Appointment");
                  return <>{who} · currently {new Date(selectedAppointment.startTime).toLocaleDateString()} at {formatTime(selectedAppointment.startTime)}. The length stays the same.</>;
                })()}
              </DialogDescription>
            </DialogHeader>
            <div className="grid grid-cols-2 gap-3 py-2">
              <div className="space-y-1">
                <Label htmlFor="reschedule-date">New date</Label>
                <Input id="reschedule-date" type="date" value={rescheduleDate}
                  onChange={(e) => { setRescheduleDate(e.target.value); setRescheduleOverlap(false); }}
                  data-testid="input-reschedule-date" />
              </div>
              <div className="space-y-1">
                <Label htmlFor="reschedule-time">New time</Label>
                <Input id="reschedule-time" type="time" value={rescheduleTime}
                  onChange={(e) => { setRescheduleTime(e.target.value); setRescheduleOverlap(false); }}
                  data-testid="input-reschedule-time" />
              </div>
            </div>
            {selectedAppointment && (selectedAppointment as any).seriesId && (
              <p className="text-sm text-muted-foreground">Only this visit moves. The rest of the recurring series keeps its times.</p>
            )}
            {rescheduleOverlap && (
              <p className="text-sm text-amber-700" role="alert" data-testid="text-reschedule-overlap">
                This therapist already has an appointment at that time. Pick another time, or book it anyway.
              </p>
            )}
            <DialogFooter>
              <Button variant="ghost" onClick={() => setShowRescheduleDialog(false)}>Keep current time</Button>
              <Button
                onClick={submitReschedule}
                disabled={!rescheduleDate || !rescheduleTime || rescheduleMutation.isPending}
                data-testid="button-confirm-reschedule"
              >
                {rescheduleMutation.isPending ? 'Saving…' : rescheduleOverlap ? 'Book anyway' : 'Reschedule'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Cancel Appointment Dialog */}
        <Dialog open={showCancelDialog} onOpenChange={(open) => { setShowCancelDialog(open); if (!open) { delete (window as any).__cancelSeriesId; } }}>
          <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {(() => {
                  if (!selectedAppointment) return "Cancel Appointment";
                  const patient = patients.find((p: any) => p.id === selectedAppointment.patientId);
                  const patientName = patient
                    ? `${(patient as any).firstName} ${(patient as any).lastName}`
                    : null;
                  return patientName
                    ? `Cancel ${patientName}'s appointment`
                    : "Cancel Appointment";
                })()}
              </DialogTitle>
              <DialogDescription>
                {selectedAppointment && (() => {
                  const patient = patients.find((p: any) => p.id === selectedAppointment.patientId);
                  const patientName = patient
                    ? `${(patient as any).firstName} ${(patient as any).lastName}`
                    : null;
                  const date = new Date(selectedAppointment.startTime).toLocaleDateString();
                  const time = formatTime(selectedAppointment.startTime);
                  // Patient name first (the question every user asks when
                  // they click an appointment is "whose appointment is
                  // this?"). Type ("Walk-in" / "Therapy Session") is
                  // secondary context.
                  if (patientName) {
                    return (
                      <>
                        {patientName} — {selectedAppointment.title || "Appointment"} on {date} at {time}
                      </>
                    );
                  }
                  return (
                    <>Cancel appointment: {selectedAppointment.title} on {date} at {time}</>
                  );
                })()}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              <div className="space-y-2">
                <Label>Cancellation Reason</Label>
                <Select value={cancelReason} onValueChange={setCancelReason}>
                  <SelectTrigger><SelectValue placeholder="Select a reason" /></SelectTrigger>
                  <SelectContent>
                    {CANCELLATION_REASONS.map((r) => (
                      <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Cancelled By</Label>
                <Select value={cancelledBy} onValueChange={setCancelledBy}>
                  <SelectTrigger><SelectValue placeholder="Who is cancelling?" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="patient">Patient</SelectItem>
                    <SelectItem value="therapist">Therapist</SelectItem>
                    <SelectItem value="admin">Admin</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>Notes (optional)</Label>
                <Textarea
                  placeholder="Additional details..."
                  value={cancelNotes}
                  onChange={(e) => setCancelNotes(e.target.value)}
                />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowCancelDialog(false)}>Back</Button>
              <Button variant="destructive" onClick={handleCancelAppointment} disabled={cancelMutation.isPending || !cancelReason}>
                <XCircle className="w-4 h-4 mr-2" />Confirm Cancel
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Series Action Dialog — "This appointment only" vs "All future" */}
        <Dialog open={showSeriesActionDialog} onOpenChange={setShowSeriesActionDialog}>
          <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Recurring Appointment</DialogTitle>
              <DialogDescription>
                This appointment is part of a recurring series. What would you like to do?
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-4">
              <Button
                variant="outline"
                className="w-full justify-start h-auto p-4"
                onClick={handleSeriesActionSingle}
              >
                <div className="text-left">
                  <div className="font-medium">This appointment only</div>
                  <div className="text-sm text-slate-500">Cancel only this single appointment</div>
                </div>
              </Button>
              <Button
                variant="outline"
                className="w-full justify-start h-auto p-4"
                onClick={() => {
                  if (!seriesActionAppointment || !(seriesActionAppointment as any).seriesId) return;
                  setShowSeriesActionDialog(false);
                  // For cancel-all, go through the cancel dialog with a series flag
                  setCancelReason("");
                  setCancelNotes("");
                  setCancelledBy("");
                  setSelectedAppointment(seriesActionAppointment);
                  // Mark that we want to cancel the whole series
                  (window as any).__cancelSeriesId = (seriesActionAppointment as any).seriesId;
                  setShowCancelDialog(true);
                }}
              >
                <div className="text-left">
                  <div className="font-medium">This and all future appointments</div>
                  <div className="text-sm text-slate-500">Cancel all remaining appointments in this series</div>
                </div>
              </Button>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setShowSeriesActionDialog(false)}>Back</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* Availability Dialog */}
        <Dialog open={showAvailability} onOpenChange={setShowAvailability}>
          <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>Manage Availability</DialogTitle>
              <DialogDescription>Set your regular working hours for each day of the week.</DialogDescription>
            </DialogHeader>
            <div className="space-y-4 py-4">
              {DAYS.map((day, idx) => {
                const slot = availability.find(a => a.dayOfWeek === idx);
                return (
                  <div key={day} className="flex items-center gap-4">
                    <div className="w-24 font-medium">{day}</div>
                    <input
                      type="checkbox"
                      checked={!!slot}
                      onChange={(e) => e.target.checked
                        ? setAvailability([...availability, { dayOfWeek: idx, startTime: "09:00", endTime: "17:00" }])
                        : setAvailability(availability.filter(a => a.dayOfWeek !== idx))}
                      className="w-4 h-4"
                    />
                    {slot && (
                      <>
                        <Input type="time" value={slot.startTime} onChange={(e) => setAvailability(availability.map(a => a.dayOfWeek === idx ? { ...a, startTime: e.target.value } : a))} className="w-32" />
                        <span>to</span>
                        <Input type="time" value={slot.endTime} onChange={(e) => setAvailability(availability.map(a => a.dayOfWeek === idx ? { ...a, endTime: e.target.value } : a))} className="w-32" />
                      </>
                    )}
                  </div>
                );
              })}
            </div>
            <DialogFooter>
              <Button onClick={() => { setShowAvailability(false); toast({ title: "Availability Saved", description: "Your availability has been updated." }); }}>Save Changes</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <CopayModal
          appointmentId={copayModalFor}
          open={copayModalFor != null}
          onOpenChange={(o) => !o && setCopayModalFor(null)}
          onProceed={() => {
            if (copayModalFor != null) {
              checkInMutation.mutate(copayModalFor);
            }
            setCopayModalFor(null);
          }}
        />
      </div>
    </div>
  );
}
