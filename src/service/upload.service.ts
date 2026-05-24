import multer from 'multer'
import pdfParse from 'pdf-parse'
import { PatientService } from './patient.service'
import { ChatService } from './chat.service'
import { isNil } from 'lodash'
import { IReports, UserProfile } from '../typings'
import { UploadedFileDto } from '../dto'
import { resolveDoctorId, resolvePatientId } from '../utils'
import { LoggerProvider } from '../provider'
import { TimezoneUtil } from '../utils/timezone.util'
const loggerProvider = LoggerProvider.Instance
// This keeps the file in memory as Buffer instead of saving to disk
const storage = multer.memoryStorage()
export const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max file size
})

export class UploadService {
  private static instance: UploadService
  static async saveReportFile(body: UploadedFileDto, userProfile: UserProfile, file: Express.Multer.File) {
    try {
      let summary = ''
      const patientId = await resolvePatientId(
        {
          patientId: body.patientId,
          patientName: body.patientName,
        },
        userProfile.orgId,
      )
      const data = {
        patientId,
        fileUrl: file.path,
        description: summary,
        orgId: userProfile.orgId,
        reportType: body.reportType,
        createdBy: userProfile.userId,
        createdAt: TimezoneUtil.nowUTC(),
        fileType: file.mimetype.includes('pdf') ? 'pdf' : file.mimetype,
      } as Omit<IReports, 'id'>

      if (body.doctorName || body.doctorId) {
        const doctorId = await resolveDoctorId(
          {
            doctorId: body.doctorId,
            doctorName: body.doctorName,
          },
          userProfile.orgId,
        )
        data['doctorId'] = doctorId
      }

      if (file.mimetype === 'application/pdf') {
        const parsed = await pdfParse(file.buffer)
        const rawText = parsed.text
        summary = await ChatService.Instance.summarizeWithAgents(rawText, userProfile)
      } else {
        summary = 'File uploaded successfully (non-PDF, no text extraction).'
      }

      await PatientService.Instance.saveReport({ ...data, description: summary })

      return summary
    } catch (error: any) {
      loggerProvider.logger.error('saveReportFile_Error', {
        error: error.message,
        stack: error.stack,
        patientId: body.patientId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  public static get Instance() {
    try {
      if (isNil(this.instance)) this.instance = new this()

      return this.instance
    } catch (error: any) {
      loggerProvider.logger.error('getInstance_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }
}
