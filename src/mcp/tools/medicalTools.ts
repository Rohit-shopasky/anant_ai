import LeadTools from './LeadTools.json'
import AppointmentTools from './AppointmentTools.json'
import PatientTools from './PatientTools.json'
import DoctorTools from './DoctorTools.json'
import SOPTools from './SOPTools.json'
import TaskTools from './TaskTools.json'

const MedicalTools = [...LeadTools, ...AppointmentTools, ...PatientTools, ...DoctorTools, ...SOPTools, ...TaskTools]

export { MedicalTools, PatientTools, LeadTools, AppointmentTools, DoctorTools, SOPTools, TaskTools }
