import { JsonController, Post, Body, Get, QueryParams } from 'routing-controllers'
import { DoctorService } from '../service'
import { Authorize, CurrentUser } from '../decorators'
import { Role, UserProfile } from '../typings'
import { HospitalRole } from '../config' // Adjust the path as needed
import { CreateDoctorDto, GetDoctorQueryDto } from '../dto'
import { OpenAPI } from 'routing-controllers-openapi'

@JsonController('/doctor')
export class DoctorController {
  private doctorService = DoctorService.Instance
  @Post('/')
  @Authorize([Role.ADMIN, Role.RECEPTIONIST])
  @OpenAPI({
    summary: 'Create a new doctor',
    description: 'Registers a new doctor in the organization. Only ADMIN and RECEPTIONIST roles can create doctors. The doctor is created as an active user with the DOCTOR role.',
    tags: ['Doctor'],
    requestBody: {
      description: 'Doctor registration details',
      content: {
        'application/json': {
          example: {
            name: 'Dr. Rajesh Patel',
            email: 'rajesh.patel@clinic.com',
            mobileNumber: '+919876543210',
            specialization: ['Reproductive Medicine', 'IVF', 'Gynecology'],
            languagesSpoken: ['English', 'Hindi', 'Gujarati'],
            experienceYears: 15,
            qualifications: ['MBBS', 'MD Obstetrics & Gynecology', 'Fellowship in Reproductive Medicine'],
          },
        },
      },
    },
    responses: {
      '200': {
        description: 'Doctor created successfully',
        content: {
          'application/json': {
            example: {
              success: true,
              data: {
                doctorId: '669960860c8379e64aea586a',
                name: 'Dr. Rajesh Patel',
                email: 'rajesh.patel@clinic.com',
                mobileNumber: '+919876543210',
                specialization: ['Reproductive Medicine', 'IVF', 'Gynecology'],
                languagesSpoken: ['English', 'Hindi', 'Gujarati'],
                experienceYears: 15,
                qualifications: ['MBBS', 'MD Obstetrics & Gynecology', 'Fellowship in Reproductive Medicine'],
                isActive: true,
              },
            },
          },
        },
      },
      '400': { description: 'Bad request - missing required fields or invalid data' },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '403': { description: 'Forbidden - only ADMIN or RECEPTIONIST allowed' },
      '409': { description: 'Conflict - doctor with this email or mobile number already exists' },
    },
  })
  async saveNewDoctor(@Body() body: CreateDoctorDto, @CurrentUser() userProfile: UserProfile) {
    const response = await this.doctorService.saveNewDoctor(body, userProfile)
    return response
  }

  @Get('/')
  @Authorize(HospitalRole)
  @OpenAPI({
    summary: 'List doctors',
    description: 'Returns a list of active doctors in the organization. Optionally filter by doctorId to get a specific doctor. Only returns non-deleted, active doctors.',
    tags: ['Doctor'],
    parameters: [
      {
        name: 'doctorId',
        in: 'query',
        required: false,
        description: 'Filter by specific doctor ID',
        schema: { type: 'string', example: '669960860c8379e64aea586a' },
      },
      {
        name: 'isActive',
        in: 'query',
        required: false,
        description: 'Filter by active status',
        schema: { type: 'boolean', default: true },
      },
    ],
    responses: {
      '200': {
        description: 'Doctor list retrieved successfully',
        content: {
          'application/json': {
            example: {
              success: true,
              data: [
                {
                  doctorId: '669960860c8379e64aea586a',
                  name: 'Dr. Rajesh Patel',
                  email: 'rajesh.patel@clinic.com',
                  specialization: ['Reproductive Medicine', 'IVF'],
                  languagesSpoken: ['English', 'Hindi'],
                  experienceYears: 15,
                  qualifications: ['MBBS', 'MD Obstetrics'],
                  isActive: true,
                },
                {
                  doctorId: '669960860c8379e64aea586b',
                  name: 'Dr. Anita Desai',
                  email: 'anita.desai@clinic.com',
                  specialization: ['Embryology', 'Andrology'],
                  languagesSpoken: ['English', 'Marathi'],
                  experienceYears: 10,
                  qualifications: ['MBBS', 'DNB'],
                  isActive: true,
                },
              ],
            },
          },
        },
      },
      '401': { description: 'Unauthorized - invalid or missing JWT token' },
      '403': { description: 'Forbidden - insufficient role' },
    },
  })
  async listDoctors(@QueryParams() query: GetDoctorQueryDto, @CurrentUser() userProfile: UserProfile) {
    const response = await this.doctorService.listDoctors({
      ...(query.doctorId && {
        doctorId: query.doctorId,
      }),
      orgId: userProfile.orgId,
      isActive:true,
      isDelete: false,
    })
    return response
  }
}
