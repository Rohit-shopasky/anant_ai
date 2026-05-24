import { JsonController, Get } from 'routing-controllers'
import { Authentication } from '../decorators/Authentication'
import { AuthenticationStrategyType } from '../typings'
import { OpenAPI } from 'routing-controllers-openapi'

@JsonController('/health')
export class healthController {
  @Get('/status')
  @Authentication(AuthenticationStrategyType.NO_AUTH)
  @OpenAPI({
    summary: 'Health check endpoint',
    description: 'Returns server running status. No authentication required.',
    tags: ['Health'],
    responses: {
      '200': {
        description: 'Server is healthy and running',
        content: {
          'application/json': {
            example: {
              message: 'Server is running',
            },
          },
        },
      },
    },
  })
  getStatus() {
    return {
      message: 'Server is running',
    }
  }
}
